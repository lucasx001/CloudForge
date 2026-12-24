import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  END,
  type LangGraphRunnableConfig,
  MessagesValue,
  START,
  StateGraph,
  StateSchema,
  interrupt,
} from "@langchain/langgraph";
import { z } from "zod";
import {
  buildTurnAttachmentPromptBundle,
  enrichMessagesWithAttachmentImages,
  syncThreadAttachmentsToSandbox,
} from "@/lib/attachments/prompt-context";
import { generateAngularCommitMessage } from "@/lib/code-agent/commit-message";
import {
  parseGitHubRepoUrl,
  pushBranchAndCreatePr,
} from "@/lib/code-agent/github";
import {
  type RepoContextIndex,
  type RepoContextSummary,
  applyFileToolRepoContext,
  buildRepoContextSummary,
  discoverRepoContext,
  extractExplicitSkillMentions,
  formatInitialRepoContextMessage,
  loadSkillDocument,
} from "@cloudforge/repo-context";
import {
  AskUserQuestionArgsSchema,
  DelegateSubagentArgsSchema,
  LoadSkillArgsSchema,
  SubmitPlanArgsSchema,
  SubagentModelTierSchema,
  SubagentRoleSchema,
  UpdatePlanArgsSchema,
  createAgentTools,
  getModeToolGuardError,
  getSubagentRoleModeGuardError,
} from "@/lib/code-agent/tools";
import { getLangGraphCheckpointer } from "@cloudforge/db/checkpointer";
import { listReadyThreadAttachments } from "@cloudforge/db";
import {
  DEFAULT_BASE_OVERHEAD_TOKENS,
  estimateMessagesTokens,
  isContextOverflowError,
  resolveCompactionThresholds,
  resolveEffectiveContextWindow,
} from "@cloudforge/llm/context-budget";
import { extractMessageText } from "@cloudforge/llm/message-utils";
import {
  cleanTextAcrossProviders,
  getAllLlmSecrets,
  resolveLlmModel,
  resolveLlmTarget,
} from "@cloudforge/llm/registry";
import { createSandboxRepoAdapter } from "@/lib/repo-context/sandbox-adapter";
import { getE2BApiKey } from "@cloudforge/sandbox/e2b-provider";
import { provisionRepoSandbox } from "@/lib/sandbox/env-snapshot";
import { buildFallbackAngularCommitMessage } from "@/lib/workbench/commit-message-format";
import {
  evictSandboxSession,
  getOrConnectSandboxSession,
  getSandboxProvider,
} from "@cloudforge/sandbox/registry";
import {
  type ChangedFileEntry,
  type SandboxSession,
  isSandboxNotFoundError,
  isVirtualAttachmentPath,
  truncateOutput,
} from "@cloudforge/sandbox/types";
import { VIRTUAL_ATTACHMENTS_PREFIX } from "@/lib/attachments/types";
import type { CompactionCardData, ContextStatusData } from "@/lib/chat/types";
import {
  CompactionStateSchema,
  type CompactionState,
  type CompactionTrigger,
  buildCompactionCardData,
  buildRehydratedPrefix,
  estimateEffectiveContextStatus,
  extractDeterministicFileLists,
  findCompactionCutPoint,
  generateCompactionSummary,
  projectMessagesForLlm,
  shouldTriggerAutoCompaction,
} from "@/lib/unified-agent/compaction";
import {
  MAX_SUBAGENTS_PER_BATCH,
  type PendingSubagentCall,
  RepoContextIndexSchema,
  type SubagentLifecycleEvent,
  type SubagentParentCustomEvent,
  formatLoadedSkillOutput,
  resolveMaxSubagentsPerTurn,
  runSubagentBatch,
} from "@/lib/unified-agent/subagent-graph";

export type SlashCommand = "plan" | "subagent" | "compact";
export type AgentTurnMode = "agent" | "plan";

// 按「Agent 执行轮次」计步（同一轮并行调用多个工具仅计 1 轮），可通过环境变量覆盖
const DEFAULT_MAX_CODE_STEPS = 500;
const DEFAULT_MAX_PLAN_STEPS = 500;
const DEFAULT_RESUME_EXTRA_STEPS = 500;

function parseEnvInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseInt(raw?.trim() ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function resolveMaxCodeSteps(): number {
  return parseEnvInt(
    process.env.AGENT_MAX_CODE_STEPS,
    DEFAULT_MAX_CODE_STEPS,
    10,
    2000
  );
}

function resolveMaxPlanSteps(): number {
  return parseEnvInt(
    process.env.AGENT_MAX_PLAN_STEPS,
    DEFAULT_MAX_PLAN_STEPS,
    8,
    2000
  );
}

/**
 * 为 LangGraph `stream()` 计算充足的 recursionLimit，
 * 避免复杂任务在达到 `maxSteps` 前先触发 LangGraph 默认的 25 步递归上限。
 */
export function resolveGraphRecursionLimit(): number {
  const maxTurnRounds = Math.max(resolveMaxCodeSteps(), resolveMaxPlanSteps());
  return Math.max(1100, maxTurnRounds * 2 + 100);
}

export interface AgentPlanStep {
  title: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ClarificationOption {
  key: string;
  label: string;
  description?: string;
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  options: ClarificationOption[];
  allowMultiple?: boolean;
}

export interface ClarificationAnswerItem {
  questionId: string;
  selectedKeys: string[];
  customText?: string;
}

export interface ClarificationInterruptPayload {
  kind: "clarification";
  title: string;
  context?: string;
  questions: ClarificationQuestion[];
  mode: AgentTurnMode;
}

export interface ClarificationResumePayload {
  action: "answer_clarification";
  answers: ClarificationAnswerItem[];
  note?: string;
}

export interface PlanReviewInterruptPayload {
  kind: "plan_review";
  filename: "implement.md";
  title: string;
  content: string;
  summary: string;
  repoFullName: string;
  workBranch: string;
}

export interface PlanReviewResumePayload {
  action: "approve_plan" | "revise_plan" | "cancel_plan";
  feedback?: string;
}

/** 规划审阅阶段允许的 resume 动作（运行期白名单，防止未知 action 落到 `cancel_plan` 兜底）。 */
const PLAN_REVIEW_ACTIONS = [
  "approve_plan",
  "revise_plan",
  "cancel_plan",
] as const;

/** 改动审批阶段允许的 resume 动作（运行期白名单，防止未知 action 落到 `finish` 兜底）。 */
const PUBLISH_APPROVAL_ACTIONS = ["approve_pr", "revise", "finish"] as const;

export interface PublishInterruptPayload {
  kind: "publish_pr";
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  changedFiles: ChangedFileEntry[];
  diff: string;
  branchChangedFiles?: ChangedFileEntry[];
  branchDiff?: string;
  unpushedCommitCount?: number;
  branchCommitCount?: number;
  summary: string;
  suggestedCommitMessage?: string;
  hasGithubToken: boolean;
  existingPrNumber?: number;
  existingPrUrl?: string;
}

export interface PublishResumePayload {
  action: "approve_pr" | "revise" | "finish";
  prTitle?: string;
  prBody?: string;
  feedback?: string;
}

export type AgentInterruptPayload =
  | ClarificationInterruptPayload
  | PlanReviewInterruptPayload
  | PublishInterruptPayload;

export type AgentResumePayload =
  | ClarificationResumePayload
  | PlanReviewResumePayload
  | PublishResumePayload;

export function normalizeInterruptPayload(
  raw: unknown
): AgentInterruptPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;

  if (record.kind === "clarification") {
    return record as unknown as ClarificationInterruptPayload;
  }
  if (record.kind === "plan_review") {
    return record as unknown as PlanReviewInterruptPayload;
  }
  if (record.kind === "publish_pr") {
    return record as unknown as PublishInterruptPayload;
  }
  return null;
}

export interface UnifiedAgentConfigurable {
  thread_id?: string;
  model?: string;
  githubToken?: string;
  systemPrompt?: string;
  parentRunId?: string;
}

export type UnifiedAgentCustomEvent =
  | { type: "turn_mode"; mode: AgentTurnMode }
  | {
      type: "plan_updated";
      title: string;
      steps: AgentPlanStep[];
    }
  | {
      type: "plan_doc_ready";
      filename: "implement.md";
      title: string;
      summary: string;
      content: string;
    }
  | {
      type: "clarification_asked";
      title: string;
      context?: string;
      questions: ClarificationQuestion[];
      mode: AgentTurnMode;
    }
  | {
      type: "status";
      phase:
        | "creating_sandbox"
        | "cloning"
        | "reusing_sandbox"
        | "thinking"
        | "planning"
        | "coding"
        | "compacting"
        | "collecting_diff"
        | "warning"
        | "awaiting_clarification"
        | "awaiting_plan_review"
        | "awaiting_approval"
        | "publishing";
      message: string;
    }
  | {
      type: "context_compacted";
      data: CompactionCardData;
    }
  | {
      type: "context_status";
      data: ContextStatusData;
    }
  | {
      type: "repo_context_ready";
      summary: RepoContextSummary;
    }
  | {
      type: "sandbox_ready";
      sandboxId: string;
      repoFullName: string;
      baseBranch: string;
      workBranch: string;
    }
  | {
      type: "tool_start";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
    }
  | {
      type: "tool_end";
      callId: string;
      name: string;
      output: string;
      durationMs: number;
      isError: boolean;
    }
  | {
      type: "diff_ready";
      changedFiles: ChangedFileEntry[];
      diff: string;
      branchChangedFiles: ChangedFileEntry[];
      branchDiff: string;
      unpushedCommitCount: number;
      branchCommitCount: number;
      suggestedCommitMessage?: string;
      workBranch: string;
      baseBranch: string;
    }
  | {
      type: "pr_created";
      prUrl: string;
      prNumber: number;
      workBranch: string;
      updated?: boolean;
    }
  | SubagentParentCustomEvent;

const PendingSubagentCallSchema = z.object({
  callId: z.string(),
  role: SubagentRoleSchema,
  title: z.string(),
  prompt: z.string(),
  scopePaths: z.array(z.string()).default(() => []),
  modelTier: SubagentModelTierSchema.optional(),
  skills: z.array(z.string()).default(() => []),
  planStepIndex: z.number().int().min(1).max(12).optional(),
});

const ChangedFileSchema = z.object({
  status: z.string(),
  path: z.string(),
});

const CurrentPlanStateSchema = z.object({
  title: z.string(),
  steps: z.array(
    z.object({
      title: z.string(),
      status: z.enum(["pending", "in_progress", "completed"]),
    })
  ),
});

const PendingQuestionStateSchema = z.object({
  callIds: z.array(z.string()),
  title: z.string(),
  context: z.string().optional(),
  questions: z.array(
    z.object({
      id: z.string(),
      question: z.string(),
      options: z.array(
        z.object({
          key: z.string(),
          label: z.string(),
          description: z.string().optional(),
        })
      ),
      allowMultiple: z.boolean().optional(),
    })
  ),
});

/**
 * 统一 Codex / Claude Code 风格智能编码 Agent 状态：
 * - 不再硬编码拆分 chat / plan / code 三套独立路由，由单一智能 Agent 结合用户输入与仓库上下文自主决策
 * - 支持内置 `/plan` 斜杠命令进入只读规划模式，输出 `implement.md` 供用户审阅后再实施
 * - 规划与编码过程中遇到不明确问题时，通过 `ask_user_question` 主动暂停提问（提供 A/B/C 选项），拿到用户选择后继续执行
 */
const UnifiedAgentState = new StateSchema({
  messages: MessagesValue,

  // 本轮请求控制
  turnInput: z.string().default(""),
  turnAttachmentIds: z.array(z.string()).default(() => []),
  slashCommand: z.enum(["none", "plan", "subagent", "compact"]).default("none"),
  turnMode: z.enum(["agent", "plan"]).default("agent"),
  subagentCommandActive: z.boolean().default(false),
  activeModel: z.string().default(""),

  // 非破坏性上下文压缩单指针状态
  compaction: CompactionStateSchema.nullable().default(null),
  workspaceTreePreview: z.string().default(""),
  pendingCompactTrigger: z
    .enum(["none", "manual", "auto", "overflow"])
    .default("none"),
  overflowCompactionRetried: z.boolean().default(false),

  // /plan 模式产物（implement.md）
  planTitle: z.string().default(""),
  planSummary: z.string().default(""),
  planDoc: z.string().default(""),
  planSubmitted: z.boolean().default(false),
  planNudgeCount: z.number().default(0),

  // Agent 编码模式实时执行计划（update_plan 持久化，跨中断恢复保留，新回合重置）
  currentPlan: CurrentPlanStateSchema.nullable().default(null),
  planLastUpdatedStep: z.number().default(0),

  // 主动提问挂起态（tools -> ask_user 节点交接）
  pendingQuestion: PendingQuestionStateSchema.nullable().default(null),

  // 子代理委派队列（tools -> run_subagents 节点交接）与本轮累计派发计数
  pendingSubagentCalls: z
    .array(PendingSubagentCallSchema)
    .default(() => []),
  subagentCountInTurn: z.number().default(0),

  // 云端工作区状态
  repoUrl: z.string().default(""),
  repoFullName: z.string().default(""),
  baseBranch: z.string().default(""),
  workBranch: z.string().default(""),
  sandboxId: z.string().default(""),
  sandboxRepoUrl: z.string().default(""),
  workspaceNotedSandboxId: z.string().default(""),
  repoContext: RepoContextIndexSchema.nullable().default(null),
  repoContextDigest: z.string().default(""),
  repoContextStale: z.boolean().default(false),
  loadedSkillNames: z.array(z.string()).default(() => []),
  injectedInstructionPaths: z.array(z.string()).default(() => []),
  hintedSkillNamesInTurn: z.array(z.string()).default(() => []),
  stepCount: z.number().default(0),
  toolCallCount: z.number().default(0),
  maxSteps: z.number().default(DEFAULT_MAX_CODE_STEPS),
  mutatedInTurn: z.boolean().default(false),
  // 沙箱被 E2B 回收重建后，检查点里的 Unified Diff 未能成功回放（git apply 失败）。
  // 此时 state.diff 与沙箱真实状态不一致，必须在 agent 下一次推理时明确提醒，
  // 否则用户改动会被静默丢失（UI 显示有 diff，沙箱却是干净的）。
  diffRestoreFailed: z.boolean().default(false),
  changedFiles: z.array(ChangedFileSchema).default(() => []),
  diff: z.string().default(""),
  branchChangedFiles: z.array(ChangedFileSchema).default(() => []),
  branchDiff: z.string().default(""),
  unpushedCommitCount: z.number().default(0),
  branchCommitCount: z.number().default(0),
  unpushedDiff: z.string().default(""),
  suggestedCommitMessage: z.string().default(""),
  lastSummary: z.string().default(""),

  // 人工审阅决策状态
  decision: z
    .enum([
      "pending",
      "approve_pr",
      "revise",
      "finish",
      "approve_plan",
      "revise_plan",
      "cancel_plan",
    ])
    .default("pending"),
  prTitle: z.string().default(""),
  prBody: z.string().default(""),
  prUrl: z.string().default(""),
  prNumber: z.number().default(0),
});

/**
 * 全局唯一、100% 静态不变的系统提示词（不含任何会话动态变量、分支名或步数状态）。
 * 配合固定顺序的全量工具定义，确保 `/plan` 与 `agent` 两种模式、多轮工具调用、HITL 审批恢复及跨会话同仓库调用
 * 始终共享完全一致的 Prompt KV Cache 前缀。
 */
const UNIFIED_SYSTEM_PROMPT = [
  "你是 CloudForge，一个参考 Codex 与 Claude Code 工作方式的自主云端编程 Agent，运行在已绑定当前 GitHub 仓库的隔离 E2B 沙箱中。",
  "请根据用户提问所使用的语言（或用户明确指定的语言），使用清晰、准确的 Markdown 与用户交流。",
  "",
  "固定沙箱环境约定：",
  "- 仓库本地工作目录恒为：`/home/user/repo`（所有文件工具路径均相对此根目录；具体仓库名、基准分支、工作分支与目录概览以对话中的工作区就绪消息为准）。",
  "- 用户在对话中上传的本地附件同步存放于只读虚拟路径 `.attachments/`（实际映射到仓库外的 `/home/user/.cloudforge/attachments/`，不污染 Git 状态）；可通过只读工具 `read_file` / `search_code` / `list_files` 访问超长附件原文或 `.extracted.txt`。除非用户明确要求将某附件加入代码库，否则不要将其复制到仓库目录内。",
  "",
  "你支持两种协作模式（均共享同一套工具定义，当前激活模式以用户消息及对话中的模式切换提示为准，默认为 Agent 编码模式）：",
  "",
  "### 模式一：Agent 编码模式（默认）",
  "请根据用户输入的实际意图自主判断最佳工作方式（不要机械套用固定模板）：",
  "1. 纯技术问答 / 架构讨论 / 概念对比：直接用清晰简洁的 Markdown 回答，无需调用任何工具。",
  "2. 询问当前仓库的结构、代码逻辑、实现原理或排查问题：按需调用只读工具（`list_files` / `search_code` / `read_file`）查证真实代码后直接回答，不要修改任何文件。",
  "3. 明确的小 Bug 修复、文案补充或局部代码改动：先阅读相关代码确认上下文，再使用 `edit_file` / `write_file` 精准最小改动，必要时通过 `run_command` 验证，最后汇总结果。",
  "4. 较复杂的需求、多文件重构或新功能开发：",
  "   - 如果需求存在不明确之处、关键边界条件缺失或存在多种合理的技术/交互方案，**先调用 `ask_user_question` 主动向用户提问，并给出清晰的 A、B、C 等候选选项**，待用户反馈后再继续。",
  "   - 在动手改代码前，先调用 `update_plan` 制定简洁的分步执行计划（通常 3~8 步，最多 12 步），并将当前立即要执行的步骤标为 `in_progress`（普通单线编码时同一时刻保持最多 1 个 `in_progress`）。`update_plan` 不消耗步数预算，可与 `read_file` / `edit_file` / `run_command` 在同一轮并行调用：每完成并核验一步立即更新为 `completed` 并推进下一步，输出最终总结前务必将全部已完成步骤更新为 `completed`。",
  "   - 逐步实施代码改动，完成后运行可用的 typecheck / lint / test 验证并自检 `git_diff`。",
  "5. Agent 编码模式约束：",
  "   - 修改任何现有文件前务必先用 `read_file` 核对内容；优先用 `edit_file` 局部修改，保持原有风格。",
  "   - Git 提交与推送规范：默认情况下不要主动执行 `git commit` 或 `git push`，让代码改动保持在工作区未提交状态以便用户在右侧「变更审阅」面板审阅后再提交；**但当用户在提示词中明确要求你执行 `git commit`、`git push`（或提交/推送变更）时，你可以直接通过 `run_command` 执行 `git add`、`git commit`（遵循 Angular Commit 规范，除非用户指定提交说明）以及 `git push`**（沙箱已自动按需注入临时 GitHub 凭证，直接 `git push` 即可安全推送当前工作分支；禁止向基准主分支强制推送或未经明确要求直接推送主分支）。",
  "   - **不要在 Agent 编码模式下调用 `submit_plan`**（该工具仅用于 `/plan` 规划模式）。",
  "   - 如果本轮只是回答问题而没有改代码，请直接回复并结束，不要做多余的文件修改。",
  "",
  "### 模式二：`/plan` 任务规划模式（严格只读）",
  "当用户使用 `/plan` 发起任务或对话收到进入 `/plan` 模式的提示时，必须严格遵守以下只读规划规范：",
  "1. 严格只读：**禁止调用 `edit_file`、`write_file`、`run_command`、`git_diff` 与 `update_plan`**，禁止修改仓库源码。",
  "2. 立即探索：直接调用只读工具（`list_files` / `search_code` / `read_file`）调研仓库目录、现有架构、关键文件、依赖与代码约定。**需要探索时请直接发起工具调用，切勿仅回复一句「我将先查看仓库」而不调用工具。** 探索保持聚焦高效（通常 3~8 次关键读取即可），无需遍历无关文件。",
  "3. 主动澄清：如果需求存在任何不明确、歧义、未定义的交互细节，或有多种可行的技术实现路线需要用户拍板，**必须主动调用 `ask_user_question` 向用户提问，并给出清晰的 A、B、C 等选项**（简要说明各选项的差异与权衡），根据用户选择继续完善规划。",
  "4. 输出 `implement.md`：当信息充分、关键问题都已明确后，**必须调用 `submit_plan` 工具**提交完整、结构化的 Markdown `implement.md` 文档内容（与用户提问语言一致），结束本轮规划并等待用户审阅。",
  "",
  "`implement.md` 文档建议包含以下章节（按用户提问语言组织对应标题与内容）：",
  "- `# <方案标题>`",
  "- `## 1. 背景与目标`",
  "- `## 2. 现有代码分析`（列出实际读取到的关键文件路径与现状）",
  "- `## 3. 详细实施方案`（架构设计、核心流程、关键数据结构与边界处理）",
  "- `## 4. 涉及文件与改动清单`（按文件逐一说明新增/修改点）",
  "- `## 5. 验证与测试计划`",
  "- `## 6. 风险与注意事项`",
  "",
  "### 跨模式协作能力：Subagent 子代理委派（`delegate_subagent`）",
  "你可以调用 `delegate_subagent` 将子任务派发给拥有独立隔离上下文的子代理执行（子代理看不到主对话历史，因此 `prompt` 必须自包含、写清目标与期望输出，并尽量提供 `scopePaths`）：",
  "- 可选角色：`explore`（只读代码调研，默认使用轻量快速模型 `fast`，`/plan` 与 `agent` 均可并行派发）、`reviewer`（只读评审排查，`/plan` 与 `agent` 均可并行派发）、`verifier`（只读+运行测试/typecheck/lint，仅 `agent` 可用）、`coder`（独立子模块编码实现，仅 `agent` 可用）。",
  "- 触发优先级：",
  "  1. **用户明确要求（最高优先级）**：当用户使用 `/subagent` 命令，或在自然语言中明确说「使用 subagent / 子代理 / 并行分派」来完成任务时，你**必须**响应用户意图，先最多用 1~2 步快速确认目录边界（如已明确可直接派发），随后将核心调研/审查/编码/验证任务拆解并调用 `delegate_subagent` 委派执行。",
  "  2. **自主判断（中优先级）**：即使用户未显式提及，当任务涉及同时调研 2~4 个独立模块、隔离大范围代码搜索以免撑爆主上下文、或需要“实现 + 独立验证”分离时，可自主使用 `delegate_subagent`（在 `/plan` 模式下也鼓励并行派发多个 `explore` / `reviewer` 子代理）。",
  "  3. **轻量任务直接执行**：仅读取 1~2 个文件、简单问答或局部小修改，且用户未要求使用子代理时，直接调用常规工具完成，避免额外开销。",
  "- 拆解与预算规范（关键）：",
  "  1. **控制粒度与总量**：优先按子系统/职责合并为 **2~4 个粗粒度、边界互不重叠的子任务**（单批最多 4 个，单轮总计有严格数量上限，严禁按单个文件或细碎问题派发 8~10 个子代理）。",
  "  2. **任务边界清晰可收敛**：每个子代理拥有有限工具轮次，务必通过 `scopePaths` 与明确的验收问题限定范围，不要把「全仓通读」或「端到端全部改造」笼统丢给单个子代理。",
  "  3. **避免接力重试雪崩**：若某子代理因触碰轮次上限只返回了部分结果，优先复用其已有结论，对少量遗留缺口由主 Agent 直接读取或补齐，不要盲目重复派发新一轮多个子代理。",
  "  4. **与 `update_plan` 实时联动**：在 Agent 编码模式下使用子代理协作完成复杂任务时，先调用 `update_plan` 列出有序步骤，并在每次调用 `delegate_subagent` 时填写对应的 `planStepIndex`（从 1 开始）；系统会在子代理实际启动时自动将对应步骤置为 `in_progress`、顺利完成时自动置为 `completed` 并实时更新前端卡片。由主 Agent 亲自执行的整合、收尾或未绑定步骤仍需调用 `update_plan` 及时同步。",
  "",
  "### 仓库规范与 Agent Skills 遵循机制",
  "- 严格遵守工作区就绪时注入的根级规范（`AGENTS.md` / `CLAUDE.md` 等），以及读取或编辑文件时工具返回的 `<system-reminder source=\"cloudforge-repo-context\">` 子目录规范与路径级规则。",
  "- 在规划（`/plan`）或修改代码（`agent`）前，先检查工作区消息中的可用仓库 Skills 目录，对匹配当前领域的 Skill 调用 `load_skill({ name })` 加载完整规范，并在需要细分规则时继续调用 `load_skill({ name, reference })` 按需读取对应 `rules/*.md` 或参考文件。",
  "- 若工具返回中附带了 Skill 提醒或自动加载的 Skill 规范，请立即复核并使当前方案或代码与之保持一致。",
].join("\n");

const PLAN_MODE_ENTRY_REMINDER =
  "[系统提示] 当前回合已进入 `/plan` 只读规划模式：禁止调用任何写文件/执行命令工具（edit_file / write_file / run_command / git_diff / update_plan）。请直接调用只读工具调研仓库（复杂多模块调研可并行调用 `delegate_subagent` 且仅限 explore / reviewer 只读角色），按需调用 ask_user_question 澄清，信息充分后调用 submit_plan 提交完整、结构化的 Markdown `implement.md` 文档（使用与用户提问一致的语言）。";

const AGENT_MODE_RESUME_REMINDER =
  "[系统提示] 当前回合已切换回 Agent 编码模式：常规问答、只读调研与写代码工具（edit_file / write_file / run_command / git_diff / update_plan）以及全部角色的 delegate_subagent 均已恢复可用，不要调用 submit_plan。";

const SUBAGENT_COMMAND_ENTRY_REMINDER = [
  "[系统提示：用户通过 /subagent 命令显式启用了子代理协作模式]",
  "本轮你必须作为协调者（Orchestrator）工作：",
  "1. 如需摸清目录或文件边界，最多先用 1~2 步只读工具快速定位；若范围已经清晰，可直接派发；",
  "2. 若任务包含多个阶段，先（或同轮）调用 `update_plan` 列出有序执行步骤，随后将核心调研、评审、编码或验证工作按子系统/职责合并拆解为 **2~4 个职责清晰、互不重叠、自包含的子任务**，调用 `delegate_subagent` 委派执行并**传入对应的 `planStepIndex`（从 1 开始）**以便实时自动更新计划进度（相互独立的 `explore` / `reviewer` 任务请在同一步并发发出；严禁过度切分或无休止分波派发超过本轮预算）；",
  "3. 每个子代理都必须给出精准的 `scopePaths` 与可收敛的目标清单，避免其在大范围扫描中触碰轮次上限；",
  "4. 不要跳过子代理亲自包揽全部代码扫描或修改；待子代理返回结构化报告后，由你负责整合汇总、补齐少量遗留细节并同步更新剩余 `update_plan` 步骤后向用户输出最终答复。",
].join("\n");

const PLAN_SYNTHESIS_TAIL_REMINDER = [
  "你已完成对目标仓库的只读代码探索，并已收集用户的澄清选择。",
  "现在请直接基于前面已读取的真实仓库目录、代码文件内容与用户确认结果，使用与用户提问一致的语言输出一份完整、详尽、可直接指导编码落地的 Markdown `implement.md` 规划文档正文（不要调用任何工具，也不要输出「我将开始探索」之类的开场白）。",
  "文档必须包含以下结构：",
  "- `# <方案标题>`",
  "- `## 1. 背景与目标`",
  "- `## 2. 现有代码分析`（结合实际读取到的文件路径与现状）",
  "- `## 3. 详细实施方案`（架构设计、核心流程、关键配置与示例代码）",
  "- `## 4. 涉及文件与改动清单`（明确列出新增与修改的文件路径及职责）",
  "- `## 5. 验证与测试计划`",
  "- `## 6. 风险与注意事项`",
].join("\n");

function getThreadId(config?: LangGraphRunnableConfig): string {
  const tid = (config?.configurable as UnifiedAgentConfigurable | undefined)
    ?.thread_id;
  if (!tid) {
    throw new Error("UnifiedAgent 运行缺少 configurable.thread_id");
  }
  return tid;
}

/**
 * 清理历史消息中可能因中途手动停止而残留的未闭合 tool_calls，
 * 同时通过已注册 Provider 的文本清洗器剥离历史消息中可能残留的协议标记，避免污染后续推理；
 * 确保传给底层 LLM Provider 的消息序列始终满足 tool_call_id 严格配对。
 */
function sanitizeAgentMessages(messages: BaseMessage[]): BaseMessage[] {
  const answeredToolCallIds = new Set<string>();
  for (const msg of messages) {
    if (ToolMessage.isInstance(msg) && msg.tool_call_id) {
      answeredToolCallIds.add(msg.tool_call_id);
    }
  }

  const sanitized: BaseMessage[] = [];
  const emittedToolCallIds = new Set<string>();

  for (const msg of messages) {
    if (AIMessage.isInstance(msg)) {
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const rawText = extractMessageText(msg.content);
      const cleanedText = cleanTextAcrossProviders(rawText);
      const textWasCleaned = cleanedText !== rawText;

      if (toolCalls.length === 0) {
        if (textWasCleaned) {
          if (cleanedText) {
            sanitized.push(
              new AIMessage({
                content: cleanedText,
                additional_kwargs: msg.additional_kwargs,
                response_metadata: msg.response_metadata,
                id: msg.id,
              })
            );
          }
        } else {
          sanitized.push(msg);
        }
        continue;
      }

      const allAnswered = toolCalls.every(
        (call) => Boolean(call.id) && answeredToolCallIds.has(call.id!)
      );

      if (allAnswered) {
        for (const call of toolCalls) {
          if (call.id) emittedToolCallIds.add(call.id);
        }
        if (textWasCleaned) {
          sanitized.push(
            new AIMessage({
              content: cleanedText,
              tool_calls: toolCalls,
              additional_kwargs: msg.additional_kwargs,
              response_metadata: msg.response_metadata,
              id: msg.id,
            })
          );
        } else {
          sanitized.push(msg);
        }
      } else {
        const text = cleanedText.trim();
        if (text) {
          sanitized.push(new AIMessage(text));
        }
      }
      continue;
    }

    if (ToolMessage.isInstance(msg)) {
      if (msg.tool_call_id && emittedToolCallIds.has(msg.tool_call_id)) {
        sanitized.push(msg);
      }
      continue;
    }

    sanitized.push(msg);
  }

  return sanitized;
}

/**
 * 将动态运行期提醒（如步数预算提醒、最终收敛指令）仅附加在本次请求消息序列的尾部副本上：
 * - 绝不修改 `messages[0]` (SystemMessage) 与前序历史 `[0 .. lastIdx - 1]`，最大化复用 Prompt KV Cache；
 * - 当尾部消息为 `ToolMessage`（处于同一用户回合的工具调用循环内）或 `HumanMessage` 时，
 *   直接附在尾部消息内容末尾而不新增 `role: "user"` 消息，避免截断 DeepSeek Thinking 模式当轮 `reasoning_content` 回传链；
 * - 不修改 Checkpointer 中持久化的原始消息，确保前端历史渲染洁净。
 */
function appendTailReminder(
  messages: BaseMessage[],
  reminderText: string
): BaseMessage[] {
  const trimmed = reminderText.trim();
  if (!trimmed) {
    return messages;
  }

  const reminderBlock = `<system-reminder>\n${trimmed}\n</system-reminder>`;
  if (messages.length === 0) {
    return [
      new HumanMessage({
        content: `[系统提示]\n${reminderBlock}`,
        additional_kwargs: { cloudforge_internal: true },
      }),
    ];
  }

  const lastIdx = messages.length - 1;
  const last = messages[lastIdx];

  if (ToolMessage.isInstance(last)) {
    const prevText = extractMessageText(last.content);
    const nextContent = prevText
      ? `${prevText}\n\n${reminderBlock}`
      : reminderBlock;
    return [
      ...messages.slice(0, lastIdx),
      new ToolMessage({
        tool_call_id: last.tool_call_id,
        name: last.name,
        content: nextContent,
        additional_kwargs: last.additional_kwargs,
        response_metadata: last.response_metadata,
        id: last.id,
      }),
    ];
  }

  if (HumanMessage.isInstance(last)) {
    if (Array.isArray(last.content)) {
      return [
        ...messages.slice(0, lastIdx),
        new HumanMessage({
          content: [
            ...last.content,
            { type: "text", text: `\n\n${reminderBlock}` },
          ],
          additional_kwargs: last.additional_kwargs,
          response_metadata: last.response_metadata,
          id: last.id,
        }),
      ];
    }
    const prevText = extractMessageText(last.content);
    const nextContent = prevText
      ? `${prevText}\n\n${reminderBlock}`
      : reminderBlock;
    return [
      ...messages.slice(0, lastIdx),
      new HumanMessage({
        content: nextContent,
        additional_kwargs: last.additional_kwargs,
        response_metadata: last.response_metadata,
        id: last.id,
      }),
    ];
  }

  return [
    ...messages,
    new HumanMessage({
      content: `[系统提示]\n${reminderBlock}`,
      additional_kwargs: { cloudforge_internal: true },
    }),
  ];
}

function formatUpdatePlanToolReply(steps: AgentPlanStep[]): string {
  const total = steps.length;
  const completed = steps.filter((s) => s.status === "completed").length;
  if (total > 0 && completed === total) {
    return `已更新任务执行计划（已完成 ${completed}/${total} 步，全部步骤已完成）。`;
  }
  const activeLabels = steps
    .map((s, idx) =>
      s.status === "in_progress" ? `${idx + 1}. ${s.title}` : null
    )
    .filter((label): label is string => Boolean(label));
  if (activeLabels.length > 0) {
    return `已更新任务执行计划（已完成 ${completed}/${total} 步；当前进行中：${activeLabels.join("、")}）。`;
  }
  return `已更新任务执行计划（已完成 ${completed}/${total} 步）。`;
}

function formatCurrentPlanReminder(plan: {
  title: string;
  steps: AgentPlanStep[];
}): string {
  const total = plan.steps.length;
  if (total === 0) return "";
  const completed = plan.steps.filter((s) => s.status === "completed").length;
  if (completed === total) return "";

  const lines = [
    `[计划进度同步提醒] 当前执行计划「${plan.title || "执行计划"}」（已完成 ${completed}/${total} 步）：`,
    ...plan.steps.map((s, idx) => `${idx + 1}. [${s.status}] ${s.title}`),
    "若当前步骤已完成或已切换到下一步，请在本轮工具调用中顺带调用 `update_plan` 同步进度（可与读写/命令工具同轮并行调用，不消耗步数预算）；所有改动与验证完成后请务必将全部已完成步骤更新为 `completed` 再输出最终总结。",
  ];
  return lines.join("\n");
}

function formatSubagentPlanSyncNotice(
  plan: { title: string; steps: AgentPlanStep[] },
  autoSynced: boolean
): string {
  const total = plan.steps.length;
  if (total === 0) return "";
  const completed = plan.steps.filter((s) => s.status === "completed").length;
  if (completed === total) {
    return autoSynced
      ? `\n\n[计划进度已自动同步] 当前执行计划「${plan.title || "执行计划"}」全部 ${total}/${total} 步已自动更新为 completed。`
      : "";
  }

  const stepLines = plan.steps.map(
    (s, idx) => `${idx + 1}. [${s.status}] ${s.title}`
  );
  if (autoSynced) {
    return [
      "",
      `[计划进度已自动同步] 当前执行计划「${plan.title || "执行计划"}」（已完成 ${completed}/${total} 步）：`,
      ...stepLines,
      "后续派发子代理时请继续填写对应的 `planStepIndex`；由主 Agent 亲自执行的整合/验证或因上限未自动勾选的步骤，请调用 `update_plan` 及时更新。",
    ].join("\n");
  }

  return [
    "",
    `[计划进度同步提醒] 当前执行计划「${plan.title || "执行计划"}」（已完成 ${completed}/${total} 步）：`,
    ...stepLines,
    "本批次子代理未触发计划自动勾选（未填写 `planStepIndex` 或有子代理失败/触碰轮次上限）。请根据以上报告调用 `update_plan` 更新步骤进度，后续派发子代理时请填写对应的 `planStepIndex`（从 1 开始）。",
  ].join("\n");
}

function normalizeQuestionList(
  rawArgs: Record<string, unknown>,
  fallbackPrefix: string
): {
  title: string;
  context?: string;
  questions: ClarificationQuestion[];
} {
  const parsed = AskUserQuestionArgsSchema.safeParse(rawArgs);
  if (parsed.success) {
    return {
      title: parsed.data.title?.trim() || "请确认以下问题后继续",
      context: parsed.data.context?.trim() || undefined,
      questions: parsed.data.questions.map((q, qIdx) => ({
        id: q.id.trim() || `${fallbackPrefix}_${qIdx + 1}`,
        question: q.question.trim(),
        allowMultiple: Boolean(q.allowMultiple),
        options: q.options.map((opt, oIdx) => ({
          key:
            opt.key.trim().toUpperCase() ||
            String.fromCharCode(65 + Math.min(oIdx, 25)),
          label: opt.label.trim(),
          description: opt.description?.trim() || undefined,
        })),
      })),
    };
  }

  // 兜底解析（兼容模型输出轻微偏差的字段）
  const rawQuestions = Array.isArray(rawArgs.questions) ? rawArgs.questions : [];
  const questions: ClarificationQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const item = rawQuestions[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    const questionText =
      typeof item.question === "string" ? item.question.trim() : "";
    if (!questionText) continue;

    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options: ClarificationOption[] = [];
    for (let j = 0; j < rawOpts.length; j += 1) {
      const opt = rawOpts[j];
      const defaultKey = String.fromCharCode(65 + Math.min(j, 25));
      if (typeof opt === "string" && opt.trim()) {
        options.push({ key: defaultKey, label: opt.trim() });
      } else if (opt && typeof opt === "object") {
        const rec = opt as Record<string, unknown>;
        const label =
          typeof rec.label === "string"
            ? rec.label.trim()
            : typeof rec.text === "string"
              ? rec.text.trim()
              : "";
        if (!label) continue;
        options.push({
          key:
            typeof rec.key === "string" && rec.key.trim()
              ? rec.key.trim().toUpperCase()
              : defaultKey,
          label,
          description:
            typeof rec.description === "string" && rec.description.trim()
              ? rec.description.trim()
              : undefined,
        });
      }
    }

    if (options.length >= 2) {
      questions.push({
        id:
          typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : `${fallbackPrefix}_${i + 1}`,
        question: questionText,
        allowMultiple: Boolean(item.allowMultiple),
        options,
      });
    }
  }

  return {
    title:
      typeof rawArgs.title === "string" && rawArgs.title.trim()
        ? rawArgs.title.trim()
        : "请确认以下问题后继续",
    context:
      typeof rawArgs.context === "string" && rawArgs.context.trim()
        ? rawArgs.context.trim()
        : undefined,
    questions,
  };
}

function formatClarificationAnswersForModel(
  questions: ClarificationQuestion[],
  resumeValue: ClarificationResumePayload
): string {
  const answerMap = new Map<string, ClarificationAnswerItem>();
  for (const ans of resumeValue.answers ?? []) {
    answerMap.set(ans.questionId, ans);
  }

  const lines: string[] = ["用户已回复你的澄清问题："];

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const ans = answerMap.get(q.id);
    lines.push(`\n${i + 1}. ${q.question}`);

    if (!ans || (ans.selectedKeys.length === 0 && !ans.customText?.trim())) {
      lines.push("   - 用户选择：由你按推荐/最合理方案自行决定");
      continue;
    }

    if (ans.selectedKeys.length > 0) {
      const selectedLabels = ans.selectedKeys.map((key) => {
        const matched = q.options.find(
          (o) => o.key.toUpperCase() === key.toUpperCase()
        );
        return matched ? `${matched.key}. ${matched.label}` : key;
      });
      lines.push(`   - 用户选择：${selectedLabels.join("；")}`);
    }

    if (ans.customText?.trim()) {
      lines.push(`   - 补充说明：${ans.customText.trim()}`);
    }
  }

  if (resumeValue.note?.trim()) {
    lines.push(`\n用户整体补充：${resumeValue.note.trim()}`);
  }

  lines.push("\n请严格依据上述用户确认的结果继续推进当前任务。");
  return lines.join("\n");
}

// ============================================================
// 1. 回合初始化节点（处理普通输入或内置 /plan /subagent /compact 命令）
// ============================================================
async function prepareTurnNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const activeModel = resolveLlmModel(configurable.model);
  const input = state.turnInput.trim();

  // 手动 `/compact [可选保留重点]`：免启动 E2B 沙箱，不重置正在进行中的任务/Diff 状态，直接路由至 compact_context
  if (state.slashCommand === "compact") {
    const commandDisplay = input ? `/compact ${input}` : "/compact";
    return {
      turnAttachmentIds: [],
      activeModel,
      pendingCompactTrigger: "manual" as const,
      overflowCompactionRetried: false,
      messages: [
        new HumanMessage({
          content: commandDisplay,
          additional_kwargs: {
            cloudforge_compact_command: true,
          },
        }),
      ],
    };
  }

  const attachmentIds = Array.isArray(state.turnAttachmentIds)
    ? state.turnAttachmentIds.filter((id) => Boolean(id?.trim()))
    : [];
  const nextTurnMode: AgentTurnMode =
    state.slashCommand === "plan" ? "plan" : "agent";

  config?.writer?.({
    type: "turn_mode",
    mode: nextTurnMode,
  } satisfies UnifiedAgentCustomEvent);

  const isSubagentCommand = state.slashCommand === "subagent";
  const userMessageText =
    nextTurnMode === "plan"
      ? `/plan ${input}`
      : isSubagentCommand
        ? `/subagent ${input}`
        : input;

  const attachmentBundle =
    attachmentIds.length > 0
      ? await buildTurnAttachmentPromptBundle({
          threadId,
          attachmentIds,
        })
      : null;

  // 在模式边界持久化追加一次性内部模式说明（位于消息尾部而非改动 SystemMessage），
  // 既明确告知模型当前激活模式，又保证前序 KV Cache 100% 命中且后续多步循环严格只追加。
  const appendedMessages: BaseMessage[] = [];
  if (input || attachmentBundle) {
    appendedMessages.push(
      new HumanMessage({
        content: userMessageText,
        ...(attachmentBundle
          ? {
              additional_kwargs: {
                cloudforge_attachments: attachmentBundle.serializedAttachments,
              },
            }
          : {}),
      })
    );
  }
  if (attachmentBundle) {
    appendedMessages.push(
      new HumanMessage({
        content: attachmentBundle.internalContextText,
        additional_kwargs: {
          cloudforge_internal: true,
          cloudforge_attachment_context: true,
          ...(attachmentBundle.imageAttachmentIds.length > 0
            ? {
                cloudforge_image_attachment_ids:
                  attachmentBundle.imageAttachmentIds,
              }
            : {}),
        },
      })
    );
  }
  if (nextTurnMode === "plan") {
    appendedMessages.push(
      new HumanMessage({
        content: PLAN_MODE_ENTRY_REMINDER,
        additional_kwargs: { cloudforge_internal: true },
      })
    );
  } else if (state.turnMode === "plan") {
    appendedMessages.push(
      new HumanMessage({
        content: AGENT_MODE_RESUME_REMINDER,
        additional_kwargs: { cloudforge_internal: true },
      })
    );
  }

  if (isSubagentCommand) {
    appendedMessages.push(
      new HumanMessage({
        content: SUBAGENT_COMMAND_ENTRY_REMINDER,
        additional_kwargs: { cloudforge_internal: true },
      })
    );
  }

  return {
    turnAttachmentIds: [],
    activeModel,
    pendingCompactTrigger: "none" as const,
    overflowCompactionRetried: false,
    turnMode: nextTurnMode,
    subagentCommandActive: isSubagentCommand,
    pendingSubagentCalls: [],
    subagentCountInTurn: 0,
    hintedSkillNamesInTurn: [],
    stepCount: 0,
    toolCallCount: 0,
    maxSteps:
      nextTurnMode === "plan" ? resolveMaxPlanSteps() : resolveMaxCodeSteps(),
    mutatedInTurn: false,
    planSubmitted: false,
    planNudgeCount: 0,
    currentPlan: null,
    planLastUpdatedStep: 0,
    pendingQuestion: null,
    decision: "pending" as const,
    lastSummary: "",
    ...(nextTurnMode === "plan"
      ? { planTitle: "", planSummary: "", planDoc: "" }
      : {}),
    ...(appendedMessages.length > 0 ? { messages: appendedMessages } : {}),
  };
}

/**
 * 判断一个「可能写工作区」的工具是否真的成功产生了改动。
 * 沙箱工具失败时不会抛异常，而是以输出文本返回（edit_file → `编辑失败：…`、
 * write_file → `写入失败：…`、run_command → `exitCode: N\n\nstderr:…`），
 * 因此必须按输出文本判定，避免把失败调用算成 mutatedInTurn（会多跑一次 collect_diff）。
 * 只读工具（git_diff / read_file / search_code / list_files 等）永不置位。
 */
function didMutatingToolSucceed(toolName: string, output: string): boolean {
  const text = output.trim();
  if (!text) return false;
  if (toolName === "edit_file") return !text.startsWith("编辑失败");
  if (toolName === "write_file") return !text.startsWith("写入失败");
  if (toolName === "run_command") {
    const matched = /^exitCode:\s*(-?\d+)/.exec(text);
    return matched ? Number(matched[1]) === 0 : false;
  }
  return false;
}

/**
 * 恢复补丁的临时落盘路径：放在 `.git/` 目录内，git 不会跟踪也不会在 `git status`
 * 中显示，避免沙箱重建期间被并发的子代理 / diff 收集当作未跟踪文件计入 changedFiles。
 */
const RESTORE_PATCH_PATH = ".git/.cloudforge-restore.patch";

function routeAfterPrepareTurn(state: typeof UnifiedAgentState.State): string {
  if (state.slashCommand === "compact") {
    return "compact_context";
  }
  return "ensure_workspace";
}

/**
 * 当原云端沙箱因超时被 E2B 释放并自动重建后，尝试将检查点中保存的 Unified Diff 恢复到新沙箱中。
 */
async function applyPatchInSandbox(
  session: SandboxSession,
  diff: string
): Promise<boolean> {
  const normalized = diff.trim();
  if (!normalized) return true;

  try {
    await session.writeFile(RESTORE_PATCH_PATH, `${normalized}\n`);
    // 先 --check 确认补丁可应用，再真正 apply；失败时尝试 --3way 兜底，
    // 避免「部分应用 / 被截断的 diff」被当成恢复成功。
    const checkRes = await session.exec(
      `git apply --check --whitespace=nowarn ${RESTORE_PATCH_PATH}`,
      { cwd: session.repoDir, timeoutMs: 20_000 }
    );
    if (checkRes.exitCode !== 0) {
      const threeWayRes = await session.exec(
        `git apply --3way --whitespace=nowarn ${RESTORE_PATCH_PATH}`,
        { cwd: session.repoDir, timeoutMs: 20_000 }
      );
      return threeWayRes.exitCode === 0;
    }
    const res = await session.exec(
      `git apply --whitespace=nowarn ${RESTORE_PATCH_PATH}`,
      { cwd: session.repoDir, timeoutMs: 20_000 }
    );
    return res.exitCode === 0;
  } catch {
    return false;
  } finally {
    await session
      .exec(`rm -f ${RESTORE_PATCH_PATH}`, {
        cwd: session.repoDir,
        timeoutMs: 8_000,
      })
      .catch(() => {});
  }
}

interface LiveSandboxResult {
  session: SandboxSession;
  recreated: boolean;
  diffRestored: boolean;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  sandboxId: string;
  sandboxRepoUrl: string;
}

/**
 * 获取当前会话存活的云端沙箱并顺延超时；若原沙箱已被 E2B 销毁/超时释放，则自动重建沙箱、重新克隆仓库并尽可能恢复 Diff。
 */
async function ensureLiveSandbox(
  state: typeof UnifiedAgentState.State,
  config: LangGraphRunnableConfig | undefined,
  opts?: { forceKeepAlive?: boolean; restoreDiff?: boolean; skipReuse?: boolean }
): Promise<LiveSandboxResult> {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = configurable.githubToken?.trim() || undefined;

  if (getSandboxProvider().name === "e2b") {
    getE2BApiKey();
  }

  // 1. 优先复用当前会话已初始化且存活的沙箱，同时顺延远端 E2B 超时
  if (
    !opts?.skipReuse &&
    state.sandboxId &&
    state.sandboxRepoUrl === repo.cloneUrl
  ) {
    try {
      const existing = await getOrConnectSandboxSession(
        threadId,
        state.sandboxId,
        { forceKeepAlive: opts?.forceKeepAlive }
      );
      if (opts?.forceKeepAlive) {
        const probe = await existing.exec("pwd", { timeoutMs: 8_000 });
        if (probe.exitCode !== 0) {
          throw new Error("Sandbox probe failed");
        }
      }

      const resolvedBase = state.baseBranch || "main";
      config?.writer?.({
        type: "sandbox_ready",
        sandboxId: existing.id,
        repoFullName: repo.fullName,
        baseBranch: resolvedBase,
        workBranch: state.workBranch,
      } satisfies UnifiedAgentCustomEvent);

      return {
        session: existing,
        recreated: false,
        diffRestored: true,
        repoFullName: repo.fullName,
        baseBranch: resolvedBase,
        workBranch: state.workBranch,
        sandboxId: existing.id,
        sandboxRepoUrl: repo.cloneUrl,
      };
    } catch {
      evictSandboxSession(threadId);
    }
  }

  // 2. 原沙箱不存在或已超时释放，自动重建并恢复仓库上下文（优先复用仓库级预热快照）
  const wasExpired = Boolean(state.sandboxId);
  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch = state.workBranch || `codex/${shortId}`;
  const preferWorkBranch = Boolean(state.prNumber || state.prUrl || wasExpired);

  const { session, resolvedBaseBranch } = await provisionRepoSandbox({
    threadId,
    repo,
    baseBranch: state.baseBranch || undefined,
    workBranch,
    preferWorkBranch,
    token,
    warmupSnapshot: false,
    onStatus: (phase, message) => {
      config?.writer?.({
        type: "status",
        phase,
        message,
      } satisfies UnifiedAgentCustomEvent);
    },
  });

  const patchToRestore = state.unpushedDiff.trim() || state.diff.trim();
  let diffRestored = true;
  if (opts?.restoreDiff && patchToRestore) {
    diffRestored = await applyPatchInSandbox(session, patchToRestore);
  }

  config?.writer?.({
    type: "sandbox_ready",
    sandboxId: session.id,
    repoFullName: repo.fullName,
    baseBranch: resolvedBaseBranch,
    workBranch,
  } satisfies UnifiedAgentCustomEvent);

  return {
    session,
    recreated: true,
    diffRestored,
    repoFullName: repo.fullName,
    baseBranch: resolvedBaseBranch,
    workBranch,
    sandboxId: session.id,
    sandboxRepoUrl: repo.cloneUrl,
  };
}

const DEFAULT_REPO_INSTRUCTIONS_MAX_CHARS = 32_000;

function resolveRepoInstructionsMaxChars(): number {
  return parseEnvInt(
    process.env.REPO_INSTRUCTIONS_MAX_CHARS,
    DEFAULT_REPO_INSTRUCTIONS_MAX_CHARS,
    4_000,
    120_000
  );
}

async function preloadExplicitSkills(params: {
  session: SandboxSession;
  index: RepoContextIndex;
  turnInput: string;
  alreadyLoaded: Set<string>;
}): Promise<{
  newlyLoaded: string[];
  message: HumanMessage | null;
}> {
  const mentioned = extractExplicitSkillMentions(
    params.turnInput,
    params.index.skills
  );
  const toLoad = mentioned.filter(
    (name) =>
      !Array.from(params.alreadyLoaded).some(
        (existing) => existing.toLowerCase() === name.toLowerCase()
      )
  );
  if (toLoad.length === 0) {
    return { newlyLoaded: [], message: null };
  }

  const adapter = createSandboxRepoAdapter(params.session);
  const loadedResults = await Promise.all(
    toLoad.map((name) =>
      loadSkillDocument(adapter, params.index, { name }).catch(() => null)
    )
  );

  const newlyLoaded: string[] = [];
  const blocks: string[] = [];
  for (const res of loadedResults) {
    if (!res || !res.found) continue;
    newlyLoaded.push(res.skill.name);
    blocks.push(formatLoadedSkillOutput(res));
  }

  if (blocks.length === 0) {
    return { newlyLoaded: [], message: null };
  }

  return {
    newlyLoaded,
    message: new HumanMessage({
      content: [
        '<system-reminder source="cloudforge-repo-context">',
        "## 用户显式引用的 Skills（已自动预加载）",
        "",
        blocks.join("\n\n---\n\n"),
        "</system-reminder>",
      ].join("\n"),
      additional_kwargs: {
        cloudforge_internal: true,
        cloudforge_repo_context: true,
      },
    }),
  };
}

// ============================================================
// 2. 工作区准备节点（复用已有 E2B 沙箱并续期，或在过期时自动重建）
// ============================================================
async function ensureWorkspaceNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const live = await ensureLiveSandbox(state, config, {
    forceKeepAlive: true,
    restoreDiff: true,
  });

  await syncThreadAttachmentsToSandbox({
    threadId,
    session: live.session,
  }).catch((err) => {
    console.warn("[ensureWorkspaceNode] Failed to sync R2 attachments:", err);
  });

  const maxRootChars = resolveRepoInstructionsMaxChars();
  const isInitialNote = !state.workspaceNotedSandboxId;
  const needsInitialDiscovery = isInitialNote || state.repoContext === null;

  // 沙箱被 E2B 回收后重建、但检查点里的 Unified Diff 未能成功回放：
  // 此时 state.diff 与沙箱真实状态不一致，必须显式告警并让 agent 重新核对工作区，
  // 否则用户的改动会被静默丢失（UI 显示有 diff，沙箱却是干净的）。
  const hasPendingPatch = Boolean(
    state.diff.trim() || state.unpushedDiff.trim()
  );
  const diffRestoreFailed = hasPendingPatch && !live.diffRestored;
  if (diffRestoreFailed) {
    console.warn(
      `[ensureWorkspaceNode] 沙箱已重建但 Diff 补丁回放失败 (thread=${threadId})`
    );
    config?.writer?.({
      type: "status",
      phase: "warning",
      message:
        "云端沙箱已被重建，但检查点中保存的改动未能完整恢复（git apply 失败）；Agent 将重新核对工作区真实状态，请留意改动是否需要重做。",
    } satisfies UnifiedAgentCustomEvent);
  }

  const baseUpdate = {
    repoFullName: live.repoFullName,
    baseBranch: live.baseBranch,
    workBranch: live.workBranch,
    sandboxId: live.sandboxId,
    sandboxRepoUrl: live.sandboxRepoUrl,
    workspaceNotedSandboxId: live.sandboxId,
    diffRestoreFailed,
  };

  if (needsInitialDiscovery) {
    const appendedMessages: BaseMessage[] = [];
    let nextTreePreview = state.workspaceTreePreview;
    if (isInitialNote) {
      const initialFiles = await live.session.listFiles(".", 2);
      const treePreview =
        initialFiles.length > 0
          ? initialFiles.slice(0, 80).join("\n")
          : "（仓库为空）";
      nextTreePreview = treePreview;

      appendedMessages.push(
        new HumanMessage(
          [
            `[云端沙箱已就绪] 仓库：${live.repoFullName}（基准分支：${live.baseBranch}，当前工作分支：${live.workBranch}）`,
            `顶层文件概览：\n${treePreview}`,
          ].join("\n\n")
        )
      );
    }

    let nextIndex: RepoContextIndex | null = null;
    let nextDigest = "";
    const loadedSkillSet = new Set<string>(state.loadedSkillNames);

    try {
      const discovery = await discoverRepoContext(
        createSandboxRepoAdapter(live.session),
        { maxRootChars }
      );
      nextIndex = discovery.index;
      nextDigest = discovery.subagentDigest;

      const initialRepoMessage = formatInitialRepoContextMessage(discovery);
      if (initialRepoMessage) {
        appendedMessages.push(
          new HumanMessage({
            content: initialRepoMessage,
            additional_kwargs: {
              cloudforge_internal: true,
              cloudforge_repo_context: true,
            },
          })
        );
      }

      const preloaded = await preloadExplicitSkills({
        session: live.session,
        index: discovery.index,
        turnInput: state.turnInput,
        alreadyLoaded: loadedSkillSet,
      });
      for (const s of preloaded.newlyLoaded) loadedSkillSet.add(s);
      if (preloaded.message) {
        appendedMessages.push(preloaded.message);
      }

      const summary = buildRepoContextSummary(
        discovery.index,
        loadedSkillSet,
        state.injectedInstructionPaths
      );
      if (summary) {
        config?.writer?.({
          type: "repo_context_ready",
          summary,
        } satisfies UnifiedAgentCustomEvent);
      }
    } catch (err) {
      console.warn("[ensureWorkspaceNode] discoverRepoContext failed:", err);
    }

    return {
      ...baseUpdate,
      workspaceTreePreview: nextTreePreview,
      repoContext: nextIndex,
      repoContextDigest: nextDigest,
      repoContextStale: false,
      loadedSkillNames: Array.from(loadedSkillSet),
      ...(appendedMessages.length > 0 ? { messages: appendedMessages } : {}),
    };
  }

  // 后续轮次：若指令/规则/Skill 文件曾被修改，仅静默刷新索引，绝不改写历史消息（100% 保护 KV Cache）
  let effectiveIndex = state.repoContext;
  let effectiveDigest = state.repoContextDigest;
  let repoContextChanged = false;
  if (state.repoContextStale) {
    try {
      const refreshed = await discoverRepoContext(
        createSandboxRepoAdapter(live.session),
        { maxRootChars }
      );
      effectiveIndex = refreshed.index;
      effectiveDigest = refreshed.subagentDigest;
      repoContextChanged = true;
    } catch (err) {
      console.warn(
        "[ensureWorkspaceNode] refresh discoverRepoContext failed:",
        err
      );
    }
  }

  const loadedSkillSet = new Set<string>(state.loadedSkillNames);
  const appendedMessages: BaseMessage[] = [];
  if (effectiveIndex) {
    try {
      const preloaded = await preloadExplicitSkills({
        session: live.session,
        index: effectiveIndex,
        turnInput: state.turnInput,
        alreadyLoaded: loadedSkillSet,
      });
      if (preloaded.newlyLoaded.length > 0) {
        for (const s of preloaded.newlyLoaded) loadedSkillSet.add(s);
        repoContextChanged = true;
      }
      if (preloaded.message) {
        appendedMessages.push(preloaded.message);
      }
    } catch (err) {
      console.warn("[ensureWorkspaceNode] preloadExplicitSkills failed:", err);
    }
  }

  if (repoContextChanged && effectiveIndex) {
    const summary = buildRepoContextSummary(
      effectiveIndex,
      loadedSkillSet,
      state.injectedInstructionPaths
    );
    if (summary) {
      config?.writer?.({
        type: "repo_context_ready",
        summary,
      } satisfies UnifiedAgentCustomEvent);
    }
  }

  return {
    ...baseUpdate,
    ...(effectiveIndex !== state.repoContext
      ? { repoContext: effectiveIndex, repoContextDigest: effectiveDigest }
      : {}),
    ...(state.repoContextStale ? { repoContextStale: false } : {}),
    ...(loadedSkillSet.size !== state.loadedSkillNames.length
      ? { loadedSkillNames: Array.from(loadedSkillSet) }
      : {}),
    ...(appendedMessages.length > 0 ? { messages: appendedMessages } : {}),
  };
}

function routeAfterEnsureWorkspace(
  state: typeof UnifiedAgentState.State
): string {
  const { shouldCompact } = shouldTriggerAutoCompaction({
    messages: state.messages,
    compaction: state.compaction,
    modelId: state.activeModel || undefined,
  });
  return shouldCompact ? "compact_context" : "agent";
}

// ============================================================
// 2.5 非破坏性上下文压缩节点（手动 /compact + 自动高水位 + 溢出急救）
// ============================================================
async function compactContextNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const { provider, modelId } = resolveLlmTarget(
    configurable.model || state.activeModel || undefined
  );

  const trigger: CompactionTrigger =
    state.slashCommand === "compact"
      ? "manual"
      : state.pendingCompactTrigger !== "none"
        ? state.pendingCompactTrigger
        : "auto";
  const focusInstruction =
    trigger === "manual" ? state.turnInput.trim() || undefined : undefined;

  const contextWindow = resolveEffectiveContextWindow(modelId);
  const thresholds = resolveCompactionThresholds(contextWindow);
  const beforeStatus = estimateEffectiveContextStatus({
    messages: state.messages,
    compaction: state.compaction,
    modelId,
  });

  const keepRecentTokens =
    trigger === "manual"
      ? thresholds.manualKeepRecentTokens
      : trigger === "overflow"
        ? Math.max(1_024, Math.floor(thresholds.manualKeepRecentTokens * 0.5))
        : thresholds.autoKeepRecentTokens;

  const cut = findCompactionCutPoint({
    messages: state.messages,
    compaction: state.compaction,
    keepRecentTokens,
    trigger,
  });

  if (!cut.canCompact) {
    config?.writer?.({
      type: "context_status",
      data: beforeStatus,
    } satisfies UnifiedAgentCustomEvent);

    if (trigger === "manual") {
      const skippedCard = buildCompactionCardData({
        trigger: "manual",
        skipped: true,
        skipReason: cut.skipReason || "当前上下文占用较低，暂无需压缩。",
        tokensBefore: beforeStatus.contextTokens,
        tokensAfter: beforeStatus.contextTokens,
        contextWindow,
        compactedMessageCount: 0,
        keptMessageCount: cut.keptMessages.length,
        summary: "",
        focusInstruction,
        readFiles: state.compaction?.readFiles ?? [],
        modifiedFiles: state.compaction?.modifiedFiles ?? [],
        compactionCount: state.compaction?.compactionCount ?? 0,
        compactedAt: Date.now(),
      });

      config?.writer?.({
        type: "context_compacted",
        data: skippedCard,
      } satisfies UnifiedAgentCustomEvent);

      return {
        pendingCompactTrigger: "none" as const,
        messages: [
          new AIMessage({
            content: "",
            additional_kwargs: {
              cloudforge_compaction: skippedCard,
            },
          }),
        ],
      };
    }

    return {
      pendingCompactTrigger: "none" as const,
    };
  }

  const pct = Math.min(999, Math.round(beforeStatus.usageRatio * 100));
  config?.writer?.({
    type: "status",
    phase: "compacting",
    message:
      trigger === "manual"
        ? `正在压缩历史上下文（当前约 ${Math.round(beforeStatus.contextTokens / 1000)}k / ${Math.round(contextWindow / 1000)}k tokens）...`
        : trigger === "overflow"
          ? "检测到上下文窗口溢出，正在自动紧急压缩历史后重试..."
          : `上下文占用已达 ${pct}%（${Math.round(beforeStatus.contextTokens / 1000)}k / ${Math.round(contextWindow / 1000)}k），正在自动压缩历史上下文...`,
  } satisfies UnifiedAgentCustomEvent);

  const { readFiles, modifiedFiles } = extractDeterministicFileLists(
    cut.messagesToSummarize,
    state.compaction?.readFiles ?? [],
    state.compaction?.modifiedFiles ?? []
  );

  const readyAttachmentRows = await listReadyThreadAttachments(threadId).catch(
    () => []
  );
  const attachmentManifest = readyAttachmentRows.map((row) => ({
    filename: row.filename,
    sandboxPath: `${VIRTUAL_ATTACHMENTS_PREFIX}/${row.sandbox_rel_path}`,
    category: row.category,
    ...(row.meta_label ? { metaLabel: row.meta_label } : {}),
  }));

  const summary = await generateCompactionSummary({
    provider,
    modelId,
    messagesToSummarize: cut.messagesToSummarize,
    prevSummary: state.compaction?.summary,
    focusInstruction,
    isSplitTurn: cut.isSplitTurn,
    readFiles,
    modifiedFiles,
    summarizerInputBudgetTokens: thresholds.summarizerInputBudgetTokens,
    cacheKey: state.repoFullName || threadId,
    config,
  });

  const nextCompactionCount = (state.compaction?.compactionCount ?? 0) + 1;
  const compactedAt = Date.now();
  const rehydratedPrefix = buildRehydratedPrefix({
    summary,
    trigger,
    compactionCount: nextCompactionCount,
    focusInstruction,
    readFiles,
    modifiedFiles,
    repoFullName: state.repoFullName,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
    workspaceTreePreview: state.workspaceTreePreview,
    repoContext: state.repoContext,
    repoContextDigest: state.repoContextDigest,
    loadedSkillNames: state.loadedSkillNames,
    currentPlan: state.currentPlan,
    planDoc: state.planDoc,
    attachments: attachmentManifest,
  });

  const prefixMessage = new HumanMessage({
    content: rehydratedPrefix,
    additional_kwargs: {
      cloudforge_internal: true,
      cloudforge_compacted_prefix: true,
    },
  });
  const tokensAfter =
    DEFAULT_BASE_OVERHEAD_TOKENS +
    estimateMessagesTokens([prefixMessage, ...cut.keptMessages]);

  const nextCompaction: CompactionState = {
    summary,
    firstKeptMessageId: cut.firstKeptMessageId,
    firstKeptMessageIndex: cut.firstKeptMessageIndex,
    rehydratedPrefix,
    tokensBefore: beforeStatus.contextTokens,
    tokensAfter,
    trigger,
    compactionCount: nextCompactionCount,
    readFiles,
    modifiedFiles,
    compactedAt,
    ...(focusInstruction ? { focusInstruction } : {}),
  };

  const cardData = buildCompactionCardData({
    trigger,
    tokensBefore: beforeStatus.contextTokens,
    tokensAfter,
    contextWindow,
    compactedMessageCount: cut.messagesToSummarize.length,
    keptMessageCount: cut.keptMessages.length,
    summary,
    focusInstruction,
    readFiles,
    modifiedFiles,
    compactionCount: nextCompactionCount,
    compactedAt,
  });

  const markerMessage = new AIMessage({
    content: "",
    additional_kwargs: {
      cloudforge_compaction: cardData,
    },
  });

  config?.writer?.({
    type: "context_compacted",
    data: cardData,
  } satisfies UnifiedAgentCustomEvent);

  const afterStatus: ContextStatusData = {
    contextTokens: tokensAfter,
    contextWindow,
    usageRatio:
      contextWindow > 0
        ? Math.round((tokensAfter / contextWindow) * 10_000) / 10_000
        : 0,
    compactionCount: nextCompactionCount,
    lastCompactedAt: compactedAt,
    source: "estimated",
  };

  config?.writer?.({
    type: "context_status",
    data: afterStatus,
  } satisfies UnifiedAgentCustomEvent);

  return {
    compaction: nextCompaction,
    // 重置路径注入记录：压缩后若重新读写子目录文件，自动重新注入匹配的子目录规范与 .claude/rules
    injectedInstructionPaths: [],
    pendingCompactTrigger: "none" as const,
    messages: [markerMessage],
  };
}

function routeAfterCompactContext(
  state: typeof UnifiedAgentState.State
): string {
  if (state.slashCommand === "compact") {
    return END;
  }
  return "agent";
}

// ============================================================
// 3. 统一自主 Agent 思考与决策节点
// ============================================================
async function agentNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  let session: SandboxSession;
  let recoveredSandboxId: string | undefined;
  try {
    session = await getOrConnectSandboxSession(threadId, state.sandboxId);
  } catch (err) {
    if (!isSandboxNotFoundError(err)) throw err;
    const live = await ensureLiveSandbox(state, config, {
      forceKeepAlive: true,
      restoreDiff: true,
    });
    session = live.session;
    recoveredSandboxId = live.sandboxId;
  }

  const isPlanMode = state.turnMode === "plan";

  config?.writer?.({
    type: "status",
    phase: isPlanMode ? "planning" : state.stepCount > 0 ? "coding" : "thinking",
    message: isPlanMode
      ? state.stepCount === 0
        ? "Plan 模式：正在分析代码库并构思 implement.md 规划..."
        : `Plan 模式：正在继续探索与完善规划（第 ${state.stepCount}/${state.maxSteps} 轮${state.toolCallCount > 0 ? `，已调用 ${state.toolCallCount} 次工具` : ""}）...`
      : state.stepCount === 0
        ? "Agent 正在理解你的需求..."
        : `Agent 正在思考下一步（第 ${state.stepCount}/${state.maxSteps} 轮${state.toolCallCount > 0 ? `，已调用 ${state.toolCallCount} 次工具` : ""}）...`,
  } satisfies UnifiedAgentCustomEvent);

  const remainingSteps = Math.max(0, state.maxSteps - state.stepCount);
  const forcePlanSubmission = isPlanMode && state.stepCount >= state.maxSteps - 1;
  // 始终绑定完整且顺序固定的 12 个工具，保持 `tools` JSON Schema 前缀在所有模式与轮次间 100% 字节一致
  const tools = createAgentTools(session, {
    githubToken: configurable.githubToken,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
  });
  // 达到工具步数上限做最终纯文本总结时，保留全量 `tools` 定义并通过 `toolChoice: "none"` 禁调工具，
  // 既兼容各 Provider 推理模式，又避免解绑工具/重写历史导致 100% KV Cache 失效
  const disableToolCalls = !isPlanMode && remainingSteps === 0;
  const { provider, modelId } = resolveLlmTarget(configurable.model);

  // 动态轮次提醒仅在关键里程碑 / 边界触发，并注入消息尾部（绝不污染 SystemMessage）
  const tailReminders: string[] = [];
  if (isPlanMode) {
    if (forcePlanSubmission) {
      tailReminders.push(
        "[探索轮次已达上限] 你已完成充分的代码调研，现在请立即调用 `submit_plan` 工具提交完整的 Markdown `implement.md` 规划文档（与用户提问语言一致，涵盖背景目标、现有代码分析、详细实施方案、涉及文件清单、验证与测试计划、风险与注意事项），不要再调用其他只读探测工具。"
      );
    } else if (remainingSteps === 3) {
      tailReminders.push(
        `[轮次提醒] 当前已执行 ${state.stepCount}/${state.maxSteps} 轮探索（剩余 ${remainingSteps} 轮）。请尽快收尾调研，直接调用 \`submit_plan\` 提交完整的 Markdown \`implement.md\` 文档（与用户提问语言一致）。`
      );
    }
  } else if (remainingSteps === 0) {
    tailReminders.push(
      "[工具轮次已达上限] 当前已达到本轮工具调用上限，请不再调用任何工具，直接基于前面已读取的真实代码与执行结果，使用与用户提问一致的语言输出清晰简洁的 Markdown 最终总结。"
    );
  } else {
    if (
      state.subagentCommandActive &&
      state.stepCount >= 1 &&
      state.stepCount <= 2
    ) {
      tailReminders.push(
        "[/subagent 委派提醒] 你已完成了初步目录定位，现在请立即调用 `delegate_subagent` 将核心任务拆解派发给子代理执行，而不是继续亲自逐个读取或修改文件。"
      );
    }
    if (remainingSteps === 5 && state.stepCount > 0) {
      tailReminders.push(
        `[轮次提醒] 当前已执行 ${state.stepCount}/${state.maxSteps} 轮工具调用（剩余 ${remainingSteps} 轮）。请优先收尾核心改动、运行必要的 typecheck / test 验证并检查 git_diff，避免在上限前遗留未完成修改。`
      );
    }
    if (
      state.currentPlan &&
      state.stepCount - state.planLastUpdatedStep >= 2
    ) {
      const planReminder = formatCurrentPlanReminder(state.currentPlan);
      if (planReminder) {
        tailReminders.push(planReminder);
      }
    }
  }
  const tailReminder = tailReminders.join("\n\n");

  const baseSystemPrompt =
    configurable.systemPrompt?.trim() || UNIFIED_SYSTEM_PROMPT;

  const projectedHistory = projectMessagesForLlm({
    messages: state.messages,
    compaction: state.compaction,
  });
  // 沙箱重建后 Diff 回放失败：在尾部提醒里明确告知，避免模型假设之前的修改仍然存在。
  // 与其它 tailReminder 一样只在必要时注入，空串不注入以保护 KV Cache 前缀。
  const restoreFailedReminder = state.diffRestoreFailed
    ? "[工作区状态警告] 云端沙箱已被 E2B 回收并重建，但检查点中保存的改动未能成功恢复（git apply 失败）。请立即用 `git_diff` 与 `read_file` 核对工作区真实状态；若改动已丢失，请重新实施，绝不要假设之前的编辑仍然存在。"
    : "";
  const effectiveTailReminder = [tailReminder, restoreFailedReminder]
    .filter(Boolean)
    .join("\n\n");
  const cleanHistory = sanitizeAgentMessages(projectedHistory);
  const effectiveHistory = effectiveTailReminder
    ? appendTailReminder(cleanHistory, effectiveTailReminder)
    : cleanHistory;
  const multimodalHistory = await enrichMessagesWithAttachmentImages({
    threadId,
    messages: effectiveHistory,
  });

  // 通过统一的 LlmProvider 抽象层调用底层 AI，agentNode 零感知具体厂商协议细节
  let finalMessage: AIMessage;
  try {
    finalMessage = await provider.invoke({
      model: modelId,
      systemPrompt: baseSystemPrompt,
      messages: multimodalHistory,
      tools,
      toolChoice: disableToolCalls ? "none" : "auto",
      cacheKey: state.repoFullName || threadId,
      config,
    });
  } catch (err) {
    // 溢出急救：若底层 Provider 返回上下文超限且本步尚未重试，自动路由至 compact_context 紧急压缩后重试
    if (isContextOverflowError(err) && !state.overflowCompactionRetried) {
      const thresholds = resolveCompactionThresholds(
        resolveEffectiveContextWindow(modelId)
      );
      const emergencyCut = findCompactionCutPoint({
        messages: state.messages,
        compaction: state.compaction,
        keepRecentTokens: Math.max(
          1_024,
          Math.floor(thresholds.manualKeepRecentTokens * 0.5)
        ),
        trigger: "overflow",
      });
      if (emergencyCut.canCompact) {
        return {
          pendingCompactTrigger: "overflow" as const,
          overflowCompactionRetried: true,
          ...(recoveredSandboxId
            ? {
                sandboxId: recoveredSandboxId,
                workspaceNotedSandboxId: recoveredSandboxId,
              }
            : {}),
        };
      }
    }
    throw err;
  }

  const nextContextStatus = estimateEffectiveContextStatus({
    messages: [...state.messages, finalMessage],
    compaction: state.compaction,
    modelId,
  });
  config?.writer?.({
    type: "context_status",
    data: nextContextStatus,
  } satisfies UnifiedAgentCustomEvent);

  const responseText = extractMessageText(finalMessage.content).trim();
  const hasToolCalls =
    Array.isArray(finalMessage.tool_calls) &&
    finalMessage.tool_calls.length > 0;

  return {
    messages: [finalMessage],
    activeModel: modelId,
    overflowCompactionRetried: false,
    ...(recoveredSandboxId
      ? {
          sandboxId: recoveredSandboxId,
          workspaceNotedSandboxId: recoveredSandboxId,
        }
      : {}),
    // 仅在非工具调用的纯文本回复时更新 lastSummary，避免把「我将先探索仓库...」误当成最终总结或规划正文
    ...(!hasToolCalls && responseText ? { lastSummary: responseText } : {}),
  };
}

function routeAfterAgent(state: typeof UnifiedAgentState.State): string {
  if (state.pendingCompactTrigger === "overflow") {
    return "compact_context";
  }

  const lastMessage = state.messages[state.messages.length - 1];
  if (
    lastMessage &&
    AIMessage.isInstance(lastMessage) &&
    Array.isArray(lastMessage.tool_calls) &&
    lastMessage.tool_calls.length > 0 &&
    state.stepCount < state.maxSteps
  ) {
    return "tools";
  }

  if (state.turnMode === "plan") {
    return state.planSubmitted && state.planDoc.trim()
      ? "plan_review"
      : "finalize_plan";
  }

  if (state.mutatedInTurn) {
    return "collect_diff";
  }

  return END;
}

// ============================================================
// 4. 统一工具执行节点（沙箱工具 + update_plan + submit_plan + 排队 ask_user_question）
// ============================================================
async function toolsNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const toolRuntimeCtx = {
    githubToken: configurable.githubToken,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
  };
  let session: SandboxSession;
  let recoveredSandboxId: string | undefined;
  try {
    session = await getOrConnectSandboxSession(threadId, state.sandboxId);
  } catch (err) {
    if (!isSandboxNotFoundError(err)) throw err;
    const live = await ensureLiveSandbox(state, config, {
      forceKeepAlive: true,
      restoreDiff: true,
    });
    session = live.session;
    recoveredSandboxId = live.sandboxId;
  }
  let tools = createAgentTools(session, toolRuntimeCtx);
  let toolMap = new Map<string, StructuredToolInterface>(
    tools.map((t) => [t.name, t])
  );

  const lastMessage = state.messages[state.messages.length - 1];

  const toolCalls =
    lastMessage && AIMessage.isInstance(lastMessage)
      ? (lastMessage.tool_calls ?? [])
      : [];

  const toolMessages: ToolMessage[] = [];
  let nextStepCount = state.stepCount;
  let nextToolCallCount = state.toolCallCount;
  let executedSandboxToolInRound = false;
  let mutatedInTurn = state.mutatedInTurn;
  let planTitle = state.planTitle;
  let planSummary = state.planSummary;
  let planDoc = state.planDoc;
  let planSubmitted = state.planSubmitted;
  let currentPlan = state.currentPlan;
  let planLastUpdatedStep = state.planLastUpdatedStep;
  let updatedPlanInRound = false;

  const queuedAskCallIds: string[] = [];
  const queuedQuestions: ClarificationQuestion[] = [];
  let askTitle = "";
  let askContext: string | undefined;
  const queuedSubagentCalls: PendingSubagentCall[] = [];
  const loadedSkillSet = new Set<string>(state.loadedSkillNames);
  const injectedPathSet = new Set<string>(state.injectedInstructionPaths);
  const hintedSkillSet = new Set<string>(state.hintedSkillNamesInTurn);
  const claimedPaths = new Set<string>();
  const claimedSkills = new Set<string>();
  let repoContextStale = state.repoContextStale;

  const emitRepoContextSummary = () => {
    const summary = buildRepoContextSummary(
      state.repoContext,
      loadedSkillSet,
      injectedPathSet
    );
    if (summary) {
      config?.writer?.({
        type: "repo_context_ready",
        summary,
      } satisfies UnifiedAgentCustomEvent);
    }
  };

  for (const call of toolCalls) {
    const callId = call.id ?? crypto.randomUUID();
    const args = (call.args ?? {}) as Record<string, unknown>;

    // 0. 统一工具集运行期模式守卫（在保持全量 Schema 缓存命中的前提下，强制隔离 /plan 只读与 agent 写权限）
    const modeGuardError = getModeToolGuardError(call.name, state.turnMode);
    if (modeGuardError) {
      if (call.name !== "update_plan" && call.name !== "submit_plan") {
        nextToolCallCount += 1;
        config?.writer?.({
          type: "tool_start",
          callId,
          name: call.name,
          args,
          step: nextToolCallCount,
        } satisfies UnifiedAgentCustomEvent);
        config?.writer?.({
          type: "tool_end",
          callId,
          name: call.name,
          output: modeGuardError,
          durationMs: 0,
          isError: true,
        } satisfies UnifiedAgentCustomEvent);
      }
      toolMessages.push(
        new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content: modeGuardError,
        })
      );
      continue;
    }

    // 1. 主动澄清提问工具：交由独立 ask_user 节点调用 interrupt()，保证断点恢复幂等
    if (call.name === "ask_user_question") {
      const normalized = normalizeQuestionList(
        args,
        `q${queuedQuestions.length + 1}`
      );
      if (normalized.questions.length === 0) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content:
              "调用失败：请至少提供 1 个有效问题以及 2 个以上（如 A/B/C）的候选选项。",
          })
        );
        continue;
      }

      queuedAskCallIds.push(callId);
      if (!askTitle) askTitle = normalized.title;
      if (!askContext && normalized.context) askContext = normalized.context;
      for (const q of normalized.questions) {
        const uniqueId = queuedQuestions.some((existing) => existing.id === q.id)
          ? `${q.id}_${queuedQuestions.length + 1}`
          : q.id;
        queuedQuestions.push({ ...q, id: uniqueId });
      }
      continue;
    }

    // 2. 复杂任务实时规划清单工具
    if (call.name === "update_plan") {
      const parsed = UpdatePlanArgsSchema.safeParse(args);
      if (!parsed.success) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: `参数错误：${parsed.error.message}`,
          })
        );
        continue;
      }

      const title =
        parsed.data.title?.trim() ||
        currentPlan?.title ||
        state.turnInput.slice(0, 50) ||
        "执行计划";
      const steps: AgentPlanStep[] = parsed.data.steps.map((s) => ({
        title: s.title.trim(),
        status: s.status,
      }));
      currentPlan = { title, steps };
      updatedPlanInRound = true;

      config?.writer?.({
        type: "plan_updated",
        title,
        steps,
      } satisfies UnifiedAgentCustomEvent);

      toolMessages.push(
        new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content: formatUpdatePlanToolReply(steps),
        })
      );
      continue;
    }

    // 3. /plan 模式提交 implement.md 文档工具
    if (call.name === "submit_plan") {
      const parsed = SubmitPlanArgsSchema.safeParse(args);
      if (!parsed.success) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: `提交规划失败，请提供完整的 title、summary 与 Markdown content：${parsed.error.message}`,
          })
        );
        continue;
      }

      const trimmedContent = parsed.data.content.trim();
      if (trimmedContent.length < 120) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content:
              "提交规划失败：content 内容过短，请提供完整、结构化的 Markdown implement.md 规划文档（与用户提问语言一致，至少包含背景目标、代码现状分析、详细实施方案、涉及文件清单与验证计划）。",
          })
        );
        continue;
      }

      planTitle = parsed.data.title.trim();
      planSummary = parsed.data.summary.trim();
      planDoc = trimmedContent;
      planSubmitted = true;

      config?.writer?.({
        type: "plan_doc_ready",
        filename: "implement.md",
        title: planTitle,
        summary: planSummary,
        content: planDoc,
      } satisfies UnifiedAgentCustomEvent);

      toolMessages.push(
        new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content:
            "已成功生成 implement.md 规划文档，即将进入人工审阅节点等待用户确认。",
        })
      );
      continue;
    }

    // 3.5 子代理委派工具：校验参数、模式权限与批次上限后入队，交由独立 run_subagents 协调节点执行
    if (call.name === "delegate_subagent") {
      const parsed = DelegateSubagentArgsSchema.safeParse(args);
      if (!parsed.success) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: `调用 delegate_subagent 参数错误：${parsed.error.message}`,
          })
        );
        continue;
      }

      const roleGuardError = getSubagentRoleModeGuardError(
        parsed.data.role,
        state.turnMode
      );
      if (roleGuardError) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: roleGuardError,
          })
        );
        continue;
      }

      const maxSubagentsPerTurn = resolveMaxSubagentsPerTurn();
      const usedInTurn =
        state.subagentCountInTurn + queuedSubagentCalls.length;
      if (usedInTurn >= maxSubagentsPerTurn) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: `本轮子代理派发已达上限（共 ${maxSubagentsPerTurn} 个）。请不再派发新的子代理，直接整合已有子代理报告并在主上下文中完成剩余核验或改动。`,
          })
        );
        continue;
      }

      if (queuedSubagentCalls.length >= MAX_SUBAGENTS_PER_BATCH) {
        toolMessages.push(
          new ToolMessage({
            tool_call_id: callId,
            name: call.name,
            content: `单批次最多同时派发 ${MAX_SUBAGENTS_PER_BATCH} 个子代理（本轮总上限 ${maxSubagentsPerTurn} 个，当前已排队/已派发 ${usedInTurn} 个）。请先整合本批次结果，仅在确实必要时合并剩余任务后再派发，避免过度拆分。`,
          })
        );
        continue;
      }

      queuedSubagentCalls.push({
        callId,
        role: parsed.data.role,
        title: parsed.data.title.trim(),
        prompt: parsed.data.prompt.trim(),
        scopePaths: (parsed.data.scopePaths ?? [])
          .map((p) => p.trim())
          .filter(Boolean),
        ...(parsed.data.modelTier ? { modelTier: parsed.data.modelTier } : {}),
        ...(parsed.data.skills && parsed.data.skills.length > 0
          ? {
              skills: parsed.data.skills
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(typeof parsed.data.planStepIndex === "number"
          ? { planStepIndex: parsed.data.planStepIndex }
          : {}),
      });
      continue;
    }

    // 3.8 仓库 Skill 按需加载工具（只读，不触发 mutatedInTurn）
    if (call.name === "load_skill") {
      executedSandboxToolInRound = true;
      nextToolCallCount += 1;

      config?.writer?.({
        type: "tool_start",
        callId,
        name: call.name,
        args,
        step: nextToolCallCount,
      } satisfies UnifiedAgentCustomEvent);

      const startedAt = Date.now();
      let output = "";
      let isError = false;
      const parsed = LoadSkillArgsSchema.safeParse(args);
      if (!parsed.success) {
        output = `参数错误：${parsed.error.message}`;
        isError = true;
      } else {
        try {
          const loaded = await loadSkillDocument(
            createSandboxRepoAdapter(session),
            state.repoContext,
            parsed.data
          );
          output = formatLoadedSkillOutput(loaded);
          if (!loaded.found) {
            isError = true;
          } else {
            const wasNew = !loadedSkillSet.has(loaded.skill.name);
            loadedSkillSet.add(loaded.skill.name);
            claimedSkills.add(`load:${loaded.skill.name.toLowerCase()}`);
            if (wasNew) {
              emitRepoContextSummary();
            }
          }
        } catch (err) {
          output = `加载 Skill 异常：${err instanceof Error ? err.message : String(err)}`;
          isError = true;
        }
      }

      const durationMs = Date.now() - startedAt;
      const safeOutput = truncateOutput(output);

      config?.writer?.({
        type: "tool_end",
        callId,
        name: call.name,
        output: safeOutput,
        durationMs,
        isError,
      } satisfies UnifiedAgentCustomEvent);

      toolMessages.push(
        new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content: safeOutput,
        })
      );
      continue;
    }

    // 4. 常规云端沙箱工具（单次并发批次仅消耗 1 轮 stepCount，避免惩罚并行探索/编辑）
    executedSandboxToolInRound = true;
    nextToolCallCount += 1;
    // 注意：mutatedInTurn 的置位已移到工具「成功返回」之后（见下方 didMutatingToolSucceed），
    // 以免把失败的工具调用和只读的 git_diff 误判为产生了工作区改动。

    config?.writer?.({
      type: "tool_start",
      callId,
      name: call.name,
      args,
      step: nextToolCallCount,
    } satisfies UnifiedAgentCustomEvent);

    const startedAt = Date.now();
    let matchedTool = toolMap.get(call.name);
    let output = "";
    let isError = false;

    if (!matchedTool) {
      output = `当前模式不可用工具：${call.name}`;
      isError = true;
    } else {
      try {
        const rawResult = await matchedTool.invoke(args, config);
        output =
          typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
      } catch (err) {
        if (isSandboxNotFoundError(err)) {
          try {
            evictSandboxSession(threadId);
            const live = await ensureLiveSandbox(state, config, {
              forceKeepAlive: true,
              restoreDiff: true,
              skipReuse: true,
            });
            session = live.session;
            recoveredSandboxId = live.sandboxId;
            tools = createAgentTools(session, toolRuntimeCtx);
            toolMap = new Map<string, StructuredToolInterface>(
              tools.map((t) => [t.name, t])
            );
            matchedTool = toolMap.get(call.name);
            if (matchedTool) {
              const retryResult = await matchedTool.invoke(args, config);
              output =
                typeof retryResult === "string"
                  ? retryResult
                  : JSON.stringify(retryResult);
            } else {
              output = `当前模式不可用工具：${call.name}`;
              isError = true;
            }
          } catch (retryErr) {
            output = `工具 ${call.name} 执行异常（沙箱重建重试失败）：${retryErr instanceof Error ? retryErr.message : String(retryErr)}`;
            isError = true;
          }
        } else {
          output = `工具 ${call.name} 执行异常：${err instanceof Error ? err.message : String(err)}`;
          isError = true;
        }
      }
    }

    const durationMs = Date.now() - startedAt;
    const safeOutput = truncateOutput(output);

    // 工具「成功返回」后才置位 mutatedInTurn：失败或被守卫拒绝的调用不算改动了工作区。
    if (!isError && didMutatingToolSucceed(call.name, output)) {
      mutatedInTurn = true;
    }

    // CRITICAL P0 顺序：先发射干净的 tool_end 给 UI，再调用 repo-context hook 并将提醒追加到截断后的 ToolMessage 末尾
    config?.writer?.({
      type: "tool_end",
      callId,
      name: call.name,
      output: safeOutput,
      durationMs,
      isError,
    } satisfies UnifiedAgentCustomEvent);

    let toolMessageContent = safeOutput;
    if (
      !isError &&
      state.repoContext &&
      (call.name === "read_file" ||
        call.name === "edit_file" ||
        call.name === "write_file") &&
      typeof args.path === "string" &&
      !isVirtualAttachmentPath(args.path)
    ) {
      try {
        const hookRes = await applyFileToolRepoContext({
          adapter: createSandboxRepoAdapter(session),
          index: state.repoContext,
          toolName: call.name,
          filePath: args.path,
          alreadyInjectedPaths: injectedPathSet,
          loadedSkills: loadedSkillSet,
          hintedSkills: hintedSkillSet,
          claimedPaths,
          claimedSkills,
        });
        for (const p of hookRes.newlyInjectedPaths) injectedPathSet.add(p);
        for (const s of hookRes.newlyLoadedSkills) loadedSkillSet.add(s);
        for (const s of hookRes.newlyHintedSkills) hintedSkillSet.add(s);
        if (hookRes.indexStale) {
          repoContextStale = true;
        }
        if (
          hookRes.newlyLoadedSkills.length > 0 ||
          hookRes.newlyInjectedPaths.length > 0
        ) {
          emitRepoContextSummary();
        }
        if (hookRes.reminder) {
          toolMessageContent = `${safeOutput}\n\n${hookRes.reminder}`;
        }
      } catch (hookErr) {
        console.warn("[toolsNode] applyFileToolRepoContext failed:", hookErr);
      }
    }

    toolMessages.push(
      new ToolMessage({
        tool_call_id: callId,
        name: call.name,
        content: toolMessageContent,
      })
    );
  }

  let pendingQuestion: typeof UnifiedAgentState.State.pendingQuestion = null;
  if (queuedAskCallIds.length > 0 && queuedQuestions.length > 0) {
    pendingQuestion = {
      callIds: queuedAskCallIds,
      title: askTitle || "请确认以下问题后继续",
      context: askContext,
      questions: queuedQuestions,
    };

    config?.writer?.({
      type: "clarification_asked",
      title: pendingQuestion.title,
      context: pendingQuestion.context,
      questions: pendingQuestion.questions,
      mode: state.turnMode,
    } satisfies UnifiedAgentCustomEvent);
  }

  // 只要本轮处理过任意 tool call 就必须消耗 1 步预算：
  // update_plan / submit_plan / ask_user_question / delegate_subagent 以及被模式守卫
  // 拒绝的调用都不递增 nextToolCallCount，只靠 executedSandboxToolInRound 会让模型可以
  // 反复调用不计步的工具无限循环（stepCount 永不增长，remainingSteps 永远等于 maxSteps）。
  if (
    executedSandboxToolInRound ||
    nextToolCallCount > state.toolCallCount ||
    toolCalls.length > 0
  ) {
    nextStepCount += 1;
  }
  if (updatedPlanInRound) {
    planLastUpdatedStep = nextStepCount;
  }

  return {
    messages: toolMessages,
    ...(recoveredSandboxId
      ? {
          sandboxId: recoveredSandboxId,
          workspaceNotedSandboxId: recoveredSandboxId,
        }
      : {}),
    stepCount: nextStepCount,
    toolCallCount: nextToolCallCount,
    mutatedInTurn,
    planTitle,
    planSummary,
    planDoc,
    planSubmitted,
    currentPlan,
    planLastUpdatedStep,
    pendingQuestion,
    pendingSubagentCalls: queuedSubagentCalls,
    loadedSkillNames: Array.from(loadedSkillSet),
    injectedInstructionPaths: Array.from(injectedPathSet),
    hintedSkillNamesInTurn: Array.from(hintedSkillSet),
    repoContextStale,
  };
}

function routeAfterTools(state: typeof UnifiedAgentState.State): string {
  if (state.pendingSubagentCalls.length > 0) {
    return "run_subagents";
  }
  if (state.pendingQuestion && state.pendingQuestion.callIds.length > 0) {
    return "ask_user";
  }
  if (state.turnMode === "plan" && state.planSubmitted && state.planDoc.trim()) {
    return "plan_review";
  }
  if (state.stepCount >= state.maxSteps) {
    if (state.turnMode === "plan") return "finalize_plan";
    const { shouldCompact } = shouldTriggerAutoCompaction({
      messages: state.messages,
      compaction: state.compaction,
      modelId: state.activeModel || undefined,
    });
    return shouldCompact ? "compact_context" : "agent";
  }
  const { shouldCompact } = shouldTriggerAutoCompaction({
    messages: state.messages,
    compaction: state.compaction,
    modelId: state.activeModel || undefined,
  });
  return shouldCompact ? "compact_context" : "agent";
}

// ============================================================
// 4.5 子代理协调调度节点（受控并发池 + 沙箱共享恢复锁 + 隔离 Checkpoint）
// ============================================================
async function runSubagentsNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const calls = state.pendingSubagentCalls;
  if (calls.length === 0) {
    return { pendingSubagentCalls: [] };
  }

  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const parentModel = resolveLlmModel(configurable.model);

  // 并发启动前先统一确保沙箱活跃并续期，避免多路并发首次探测同时触发重建
  let activeLive = await ensureLiveSandbox(state, config, {
    forceKeepAlive: true,
    restoreDiff: true,
  });
  let currentSession = activeLive.session;
  let currentSandboxId = activeLive.sandboxId;
  let inflightRecovery: Promise<{
    session: SandboxSession;
    sandboxId: string;
  }> | null = null;

  const ensureSharedSandbox = async (opts?: { skipReuse?: boolean }) => {
    if (!inflightRecovery) {
      inflightRecovery = (async () => {
        if (opts?.skipReuse) {
          evictSandboxSession(threadId);
        }
        const live = await ensureLiveSandbox(
          { ...state, sandboxId: currentSandboxId },
          config,
          {
            forceKeepAlive: true,
            restoreDiff: true,
            skipReuse: opts?.skipReuse,
          }
        );
        currentSession = live.session;
        currentSandboxId = live.sandboxId;
        activeLive = live;
        return { session: live.session, sandboxId: live.sandboxId };
      })().finally(() => {
        inflightRecovery = null;
      });
    }
    return inflightRecovery;
  };

  const getSharedSession = async () => {
    if (inflightRecovery) {
      const recovered = await inflightRecovery;
      return recovered.session;
    }
    return currentSession;
  };

  const secrets = [
    configurable.githubToken,
    configurable.githubToken
      ? encodeURIComponent(configurable.githubToken)
      : undefined,
    process.env.E2B_API_KEY,
    ...getAllLlmSecrets(),
  ];

  // 若存在当前执行计划（Agent 模式），在子代理实际启动/完成时实时同步对应计划步骤并推送前端
  const workingPlan: { title: string; steps: AgentPlanStep[] } | null =
    state.turnMode === "agent" && state.currentPlan
      ? {
          title: state.currentPlan.title,
          steps: state.currentPlan.steps.map((s) => ({ ...s })),
        }
      : null;

  let planMutatedBySubagents = false;
  const boundStepTrackers = new Map<
    number,
    { total: number; completedCleanly: number }
  >();
  if (workingPlan) {
    for (const call of calls) {
      if (typeof call.planStepIndex !== "number") continue;
      const stepIdx = call.planStepIndex - 1;
      if (stepIdx < 0 || stepIdx >= workingPlan.steps.length) continue;
      const prev = boundStepTrackers.get(stepIdx);
      if (prev) {
        prev.total += 1;
      } else {
        boundStepTrackers.set(stepIdx, { total: 1, completedCleanly: 0 });
      }
    }
  }

  const emitWorkingPlanUpdate = () => {
    if (!workingPlan) return;
    config?.writer?.({
      type: "plan_updated",
      title: workingPlan.title,
      steps: workingPlan.steps.map((s) => ({ ...s })),
    } satisfies UnifiedAgentCustomEvent);
  };

  const handleSubagentStateChange =
    workingPlan && boundStepTrackers.size > 0
      ? (event: SubagentLifecycleEvent) => {
          if (typeof event.call.planStepIndex !== "number") return;
          const stepIdx = event.call.planStepIndex - 1;
          if (stepIdx < 0 || stepIdx >= workingPlan.steps.length) return;

          if (event.kind === "started") {
            if (workingPlan.steps[stepIdx].status === "pending") {
              workingPlan.steps[stepIdx] = {
                ...workingPlan.steps[stepIdx],
                status: "in_progress",
              };
              planMutatedBySubagents = true;
              emitWorkingPlanUpdate();
            }
            return;
          }

          const tracker = boundStepTrackers.get(stepIdx);
          if (
            tracker &&
            event.result.status === "completed" &&
            !event.result.hitStepLimit
          ) {
            tracker.completedCleanly += 1;
            if (
              tracker.completedCleanly >= tracker.total &&
              workingPlan.steps[stepIdx].status !== "completed"
            ) {
              workingPlan.steps[stepIdx] = {
                ...workingPlan.steps[stepIdx],
                status: "completed",
              };
              planMutatedBySubagents = true;
              emitWorkingPlanUpdate();
            }
          }
        }
      : undefined;

  const batchResult = await runSubagentBatch({
    calls,
    parentThreadId: threadId,
    parentRunId: configurable.parentRunId,
    parentModel,
    repoFullName: state.repoFullName || activeLive.repoFullName,
    baseBranch: state.baseBranch || activeLive.baseBranch,
    workBranch: state.workBranch || activeLive.workBranch,
    initialSandboxId: currentSandboxId,
    repoContext: state.repoContext,
    repoContextDigest: state.repoContextDigest,
    parentLoadedSkills: state.loadedSkillNames,
    getSession: getSharedSession,
    ensureSandbox: ensureSharedSandbox,
    parentWriter: config?.writer
      ? (ev) => config.writer?.(ev satisfies UnifiedAgentCustomEvent)
      : undefined,
    onSubagentStateChange: handleSubagentStateChange,
    signal: config?.signal,
    secrets,
  });

  const nextSubagentCountInTurn =
    state.subagentCountInTurn + batchResult.results.length;
  const maxSubagentsPerTurn = resolveMaxSubagentsPerTurn();
  const remainingSubagentQuota = Math.max(
    0,
    maxSubagentsPerTurn - nextSubagentCountInTurn
  );

  const planSyncNotice = workingPlan
    ? formatSubagentPlanSyncNotice(workingPlan, planMutatedBySubagents)
    : "";

  const toolMessages = batchResult.results.map((res, idx) => {
    const budgetTag = res.hitStepLimit
      ? ` · ⚠️ 触碰轮次上限(${res.stepCount}/${res.maxSteps})`
      : ` · rounds=${res.stepCount}/${res.maxSteps}`;
    const isLastInBatch = idx === batchResult.results.length - 1;
    const quotaNotice =
      isLastInBatch && remainingSubagentQuota <= 2
        ? remainingSubagentQuota === 0
          ? `\n\n[子代理预算提示] 本轮已派发 ${nextSubagentCountInTurn}/${maxSubagentsPerTurn} 个子代理（已达上限）。请直接整合以上报告并在主上下文中完成剩余工作。`
          : `\n\n[子代理预算提示] 本轮已派发 ${nextSubagentCountInTurn}/${maxSubagentsPerTurn} 个子代理（剩余额度 ${remainingSubagentQuota} 个）。请优先复用已有结论，避免再过度拆分派发。`
        : "";
    const stepLimitNotice = res.hitStepLimit
      ? "注意：该子代理已触碰工具轮次上限并提前收敛；请优先复用其已有结论，对少量遗留缺口由主 Agent 直接读取/补齐，避免重复派发重叠子代理。\n"
      : "";
    const trailingPlanNotice = isLastInBatch ? planSyncNotice : "";

    return new ToolMessage({
      tool_call_id: res.callId,
      name: "delegate_subagent",
      content: [
        `[Subagent 报告 · role=${res.role} · model=${res.model} · status=${res.status}${budgetTag}]`,
        `标题：${res.title}`,
        ...(stepLimitNotice ? [stepLimitNotice] : []),
        "",
        `${res.report}${quotaNotice}${trailingPlanNotice}`,
      ].join("\n"),
      additional_kwargs: {
        cloudforge_subagent: {
          subagentId: res.callId,
          batchId: res.batchId,
          role: res.role,
          title: res.title,
          prompt: res.prompt,
          scopePaths: res.scopePaths,
          model: res.model,
          status: res.status,
          stepCount: res.stepCount,
          toolCallCount: res.toolCallCount,
          durationMs: res.durationMs,
          mutated: res.mutated,
          summary: res.summary,
          ...(res.errorText ? { errorText: res.errorText } : {}),
          ...(res.usage ? { usage: res.usage } : {}),
        },
        ...(isLastInBatch && planMutatedBySubagents && workingPlan
          ? {
              cloudforge_plan_snapshot: {
                title: workingPlan.title,
                steps: workingPlan.steps.map((s) => ({ ...s })),
              },
            }
          : {}),
      },
    });
  });

  const anyMutated = batchResult.results.some((r) => r.mutated);
  const finalSandboxId = batchResult.recoveredSandboxId || currentSandboxId;

  return {
    messages: toolMessages,
    pendingSubagentCalls: [],
    subagentCountInTurn: nextSubagentCountInTurn,
    subagentCommandActive: false,
    stepCount: state.stepCount + 1,
    toolCallCount: state.toolCallCount + batchResult.results.length,
    mutatedInTurn: state.mutatedInTurn || anyMutated,
    ...(planMutatedBySubagents && workingPlan
      ? {
          currentPlan: workingPlan,
          planLastUpdatedStep: state.stepCount + 1,
        }
      : {}),
    ...(finalSandboxId && finalSandboxId !== state.sandboxId
      ? {
          sandboxId: finalSandboxId,
          workspaceNotedSandboxId: finalSandboxId,
        }
      : {}),
  };
}

function routeAfterSubagents(state: typeof UnifiedAgentState.State): string {
  if (state.pendingQuestion && state.pendingQuestion.callIds.length > 0) {
    return "ask_user";
  }
  if (state.turnMode === "plan" && state.planSubmitted && state.planDoc.trim()) {
    return "plan_review";
  }
  if (state.stepCount >= state.maxSteps && state.turnMode === "plan") {
    return "finalize_plan";
  }
  const { shouldCompact } = shouldTriggerAutoCompaction({
    messages: state.messages,
    compaction: state.compaction,
    modelId: state.activeModel || undefined,
  });
  return shouldCompact ? "compact_context" : "agent";
}

// ============================================================
// 5. 主动澄清中断节点（HITL：等待用户选择 A/B/C 选项后继续规划或编码）
// ============================================================
function askUserNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const pending = state.pendingQuestion;
  if (!pending || pending.callIds.length === 0) {
    return { pendingQuestion: null };
  }

  config?.writer?.({
    type: "status",
    phase: "awaiting_clarification",
    message: "Agent 提出了需要你确认的问题，请选择选项后继续执行",
  } satisfies UnifiedAgentCustomEvent);

  const resumeValue = interrupt<
    ClarificationInterruptPayload,
    ClarificationResumePayload
  >({
    kind: "clarification",
    title: pending.title,
    context: pending.context,
    questions: pending.questions,
    mode: state.turnMode,
  });

  const formattedReply = formatClarificationAnswersForModel(
    pending.questions,
    resumeValue
  );

  const replyToolMessages = pending.callIds.map(
    (callId) =>
      new ToolMessage({
        tool_call_id: callId,
        name: "ask_user_question",
        content: formattedReply,
      })
  );

  return {
    messages: replyToolMessages,
    pendingQuestion: null,
    maxSteps: Math.max(
      state.maxSteps,
      state.stepCount + DEFAULT_RESUME_EXTRA_STEPS
    ),
  };
}

// ============================================================
// 6. /plan 兜底收敛节点（保证在进入审阅前一定产出完整的 implement.md）
// ============================================================
function looksLikeCompletePlanDoc(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 400) return false;
  return /^#{1,3}\s+/m.test(trimmed);
}

function extractMarkdownTitle(markdown: string): string {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || "";
}

/**
 * 将包含大量 tool_calls / ToolMessage 的历史消息整理为纯文本调研摘要，
 * 避免向未绑定 tools 的 DeepSeek Chat Completions 接口传递 tool 角色消息导致兼容异常或空响应。
 */
function buildPlanSynthesisDigest(
  messages: BaseMessage[],
  turnInput: string,
  repoFullName: string
): string {
  const sections: string[] = [
    `## 原始规划需求\n${turnInput || "为当前仓库制定详细实施方案"}`,
  ];

  if (repoFullName) {
    sections.push(`## 目标仓库\n${repoFullName}`);
  }

  let workspaceOverview = "";
  const clarificationNotes: string[] = [];
  const userFeedbackNotes: string[] = [];
  const findings: Array<{ label: string; content: string }> = [];
  const seenLabels = new Set<string>();

  const toolCallMeta = new Map<
    string,
    { name: string; args: Record<string, unknown> }
  >();

  for (const msg of messages) {
    if (HumanMessage.isInstance(msg)) {
      const text = extractMessageText(msg.content).trim();
      if (msg.additional_kwargs?.cloudforge_attachment_context === true && text) {
        findings.push({
          label: "user_uploaded_attachments",
          content:
            text.length > 8000 ? `${text.slice(0, 8000)}\n...(已截断)` : text,
        });
        continue;
      }
      if (msg.additional_kwargs?.cloudforge_repo_context === true && text) {
        findings.push({
          label: "repo_context_instructions",
          content:
            text.length > 8000 ? `${text.slice(0, 8000)}\n...(已截断)` : text,
        });
        continue;
      }
      if (msg.additional_kwargs?.cloudforge_internal === true) continue;
      if (!text) continue;
      if (text.startsWith("[云端沙箱已就绪]")) {
        workspaceOverview = text;
      } else if (text.startsWith("用户审阅了 implement.md")) {
        userFeedbackNotes.push(text);
      }
      continue;
    }

    if (AIMessage.isInstance(msg)) {
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const call of calls) {
        if (call.id) {
          toolCallMeta.set(call.id, {
            name: call.name,
            args: (call.args ?? {}) as Record<string, unknown>,
          });
        }
      }
      continue;
    }

    if (ToolMessage.isInstance(msg)) {
      const text = extractMessageText(msg.content).trim();
      if (!text) continue;
      const meta = msg.tool_call_id
        ? toolCallMeta.get(msg.tool_call_id)
        : undefined;
      const toolName = meta?.name || msg.name || "tool";

      if (toolName === "ask_user_question") {
        clarificationNotes.push(text);
        continue;
      }

      if (toolName === "submit_plan" || toolName === "update_plan") {
        continue;
      }

      let label = toolName;
      if (toolName === "read_file" && typeof meta?.args.path === "string") {
        const range =
          meta.args.startLine || meta.args.endLine
            ? `:${meta.args.startLine ?? 1}-${meta.args.endLine ?? ""}`
            : "";
        label = `read_file(${meta.args.path}${range})`;
      } else if (
        toolName === "search_code" &&
        typeof meta?.args.query === "string"
      ) {
        label = `search_code("${meta.args.query}")`;
      } else if (toolName === "list_files") {
        label = `list_files(${typeof meta?.args.directory === "string" ? meta.args.directory : "."})`;
      } else if (toolName === "delegate_subagent") {
        const subRole =
          typeof meta?.args.role === "string" ? meta.args.role : "explore";
        const subTitle =
          typeof meta?.args.title === "string" ? meta.args.title : "子任务";
        label = `subagent[${subRole}]: ${subTitle}`;
      } else if (toolName === "load_skill") {
        const skillName =
          typeof meta?.args.name === "string" ? meta.args.name : "skill";
        const ref =
          typeof meta?.args.reference === "string" && meta.args.reference.trim()
            ? `:${meta.args.reference.trim()}`
            : "";
        label = `load_skill(${skillName}${ref})`;
      }

      if (seenLabels.has(label)) continue;
      seenLabels.add(label);

      const clipped =
        text.length > 2600 ? `${text.slice(0, 2600)}\n...(已截断)` : text;
      findings.push({ label, content: clipped });
    }
  }

  if (workspaceOverview) {
    sections.push(`## 工作区目录概览\n${workspaceOverview.slice(0, 2500)}`);
  }

  if (clarificationNotes.length > 0) {
    sections.push(
      `## 用户澄清决策（必须严格遵循）\n${clarificationNotes.join("\n\n---\n\n")}`
    );
  }

  if (userFeedbackNotes.length > 0) {
    sections.push(
      `## 用户修改意见\n${userFeedbackNotes.join("\n\n")}`
    );
  }

  if (findings.length > 0) {
    // 优先保留最近读取的核心代码结果，控制总上下文在安全范围内（约 28000 字符）
    const selected: string[] = [];
    let totalChars = 0;
    const budget = 28_000;
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      const item = findings[i];
      const block = `### ${item.label}\n\`\`\`\n${item.content}\n\`\`\``;
      if (totalChars + block.length > budget && selected.length > 0) {
        break;
      }
      selected.unshift(block);
      totalChars += block.length;
    }
    sections.push(`## 已读取的代码库调研结果\n\n${selected.join("\n\n")}`);
  }

  sections.push(
    "请严格基于以上真实代码调研结果与用户澄清决策，使用与用户提问一致的语言直接输出完整的 Markdown `implement.md` 文档正文。"
  );

  return sections.join("\n\n");
}

async function finalizePlanNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  if (state.planSubmitted && state.planDoc.trim()) {
    return {};
  }

  const candidateText = state.lastSummary.trim();

  // 情况 1：模型在 step 0 仅输出了一句开场白（例如 "I'll start by exploring..."）却未调用任何工具
  if (
    state.stepCount === 0 &&
    state.planNudgeCount < 1 &&
    !looksLikeCompletePlanDoc(candidateText)
  ) {
    return {
      planNudgeCount: state.planNudgeCount + 1,
      messages: [
        new HumanMessage({
          content:
            "[系统提示] 你刚才仅输出了说明文字而尚未开始探索或提交规划。请立即调用只读工具（list_files / search_code / read_file）调研仓库代码，如有不明确需求请调用 ask_user_question，信息充分后调用 submit_plan 提交完整的 Markdown implement.md 文档（与用户提问语言一致）。",
          additional_kwargs: { cloudforge_internal: true },
        }),
      ],
    };
  }

  const fallbackTitle =
    state.planTitle.trim() ||
    (state.turnInput.trim().slice(0, 60) || "实施规划方案");
  const fallbackSummary =
    state.planSummary.trim() ||
    "已基于当前仓库代码现状生成 implement.md 实施规划文档，请审阅确认。";

  // 情况 2：模型已经直接输出了完整的 Markdown 规划文档，只是忘记走 submit_plan 工具
  if (looksLikeCompletePlanDoc(candidateText)) {
    const resolvedTitle = extractMarkdownTitle(candidateText) || fallbackTitle;
    config?.writer?.({
      type: "plan_doc_ready",
      filename: "implement.md",
      title: resolvedTitle,
      summary: fallbackSummary,
      content: candidateText,
    } satisfies UnifiedAgentCustomEvent);

    return {
      planTitle: resolvedTitle,
      planSummary: fallbackSummary,
      planDoc: candidateText,
      planSubmitted: true,
    };
  }

  // 情况 3：模型已探索仓库（或达到探索步数上限）但尚未输出最终 implement.md，
  // 优先沿用完全一致的 UNIFIED_SYSTEM_PROMPT + 全量 tools + `tool_choice: "none"` + 原始历史前缀做尾部收敛，
  // 最大化命中已有探索上下文的 Prompt KV Cache；仅当主调用异常（如极端超长上下文）时降级到摘要综合兜底。
  config?.writer?.({
    type: "status",
    phase: "planning",
    message: "正在汇总代码探索结果并生成完整的 implement.md 规划文档...",
  } satisfies UnifiedAgentCustomEvent);

  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const { provider, modelId } = resolveLlmTarget(configurable.model);
  const baseSystemPrompt =
    configurable.systemPrompt?.trim() || UNIFIED_SYSTEM_PROMPT;
  const projectedHistory = projectMessagesForLlm({
    messages: state.messages,
    compaction: state.compaction,
  });
  const cleanHistory = sanitizeAgentMessages(projectedHistory);
  const synthesisMessages = await enrichMessagesWithAttachmentImages({
    threadId: getThreadId(config),
    messages: appendTailReminder(cleanHistory, PLAN_SYNTHESIS_TAIL_REMINDER),
  });

  let generatedDoc = "";
  try {
    const synthResponse = await provider.invoke({
      model: modelId,
      systemPrompt: baseSystemPrompt,
      messages: synthesisMessages,
      tools: createAgentTools(),
      toolChoice: "none",
      cacheKey: state.repoFullName || configurable.thread_id,
      config,
    });
    generatedDoc = extractMessageText(synthResponse.content).trim();
  } catch (primaryErr) {
    try {
      const digestPrompt = buildPlanSynthesisDigest(
        state.messages,
        state.turnInput,
        state.repoFullName
      );
      const fallbackResponse = await provider.invoke({
        model: modelId,
        systemPrompt: baseSystemPrompt,
        messages: [
          new HumanMessage(`${digestPrompt}\n\n${PLAN_SYNTHESIS_TAIL_REMINDER}`),
        ],
        cacheKey: state.repoFullName || configurable.thread_id,
        config,
      });
      generatedDoc = extractMessageText(fallbackResponse.content).trim();
    } catch (fallbackErr) {
      const reason =
        fallbackErr instanceof Error
          ? fallbackErr.message
          : primaryErr instanceof Error
            ? primaryErr.message
            : String(fallbackErr);
      generatedDoc = `# ${fallbackTitle}\n\n> 生成规划文档时遇到模型调用异常：${reason}\n\n请点击「修改规划」重新生成。`;
    }
  }

  const finalDoc =
    generatedDoc ||
    candidateText ||
    `# ${fallbackTitle}\n\n（未能生成规划内容，请点击「修改规划」补充要求重试。）`;
  const finalTitle = extractMarkdownTitle(finalDoc) || fallbackTitle;

  config?.writer?.({
    type: "plan_doc_ready",
    filename: "implement.md",
    title: finalTitle,
    summary: fallbackSummary,
    content: finalDoc,
  } satisfies UnifiedAgentCustomEvent);

  return {
    planTitle: finalTitle,
    planSummary: fallbackSummary,
    planDoc: finalDoc,
    planSubmitted: true,
    lastSummary: finalDoc,
    // 持久化到消息历史：既供后续「确认并开始实施」读取完整方案，也供刷新页面时还原 implement.md 卡片
    messages: [
      new AIMessage({
        content: finalDoc,
        additional_kwargs: {
          cloudforge_plan_doc: {
            filename: "implement.md",
            title: finalTitle,
            summary: fallbackSummary,
          },
        },
      }),
    ],
  };
}

function routeAfterFinalizePlan(state: typeof UnifiedAgentState.State): string {
  if (state.planSubmitted && state.planDoc.trim()) {
    return "plan_review";
  }
  return "agent";
}

// ============================================================
// 7. /plan 审阅节点（输出 implement.md 供用户 Review 后确认实施）
// ============================================================
function planReviewNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const title =
    state.planTitle.trim() ||
    (state.turnInput.trim().slice(0, 60) || "实施规划方案");
  const summary =
    state.planSummary.trim() ||
    "已生成 implement.md 规划文档，请审阅确认后决定是否开始实施。";
  const content =
    (state.planDoc || state.lastSummary || "").trim() ||
    `# ${title}\n\n> 暂未捕获到完整的规划正文，请点击「修改规划」重新生成 implement.md。`;

  // 兜底：若此前未通过 submit_plan / finalize_plan 写入 planDoc，补发 implement.md 文档事件
  if (!state.planDoc.trim()) {
    config?.writer?.({
      type: "plan_doc_ready",
      filename: "implement.md",
      title,
      summary,
      content,
    } satisfies UnifiedAgentCustomEvent);
  }

  config?.writer?.({
    type: "status",
    phase: "awaiting_plan_review",
    message:
      "implement.md 规划文档已就绪，请审阅后选择「确认并开始实施」「修改规划」或「暂不实施」",
  } satisfies UnifiedAgentCustomEvent);

  const resumeValue = interrupt<
    PlanReviewInterruptPayload,
    PlanReviewResumePayload
  >({
    kind: "plan_review",
    filename: "implement.md",
    title,
    content,
    summary,
    repoFullName: state.repoFullName,
    workBranch: state.workBranch,
  });

  // 运行期白名单校验：AgentResumePayload 是联合类型，但旧请求重放 / 前后端枚举漂移 /
  // 用户误发都可能带入未知 action。此前未知 action 会落到下方兜底的 `cancel_plan`，
  // 导致规划被静默取消且前端没有任何提示 —— 这里显式失败，让问题可见。
  if (
    !(PLAN_REVIEW_ACTIONS as readonly string[]).includes(resumeValue.action)
  ) {
    throw new Error(
      `收到未知的规划审阅操作「${String(resumeValue.action)}」，无法继续；请刷新页面后重新审阅 implement.md。`
    );
  }

  if (resumeValue.action === "approve_plan") {
    config?.writer?.({
      type: "turn_mode",
      mode: "agent",
    } satisfies UnifiedAgentCustomEvent);

    return {
      decision: "approve_plan" as const,
      turnMode: "agent" as const,
      planSubmitted: false,
      currentPlan: null,
      planLastUpdatedStep: 0,
      subagentCountInTurn: 0,
      stepCount: 0,
      toolCallCount: 0,
      maxSteps: resolveMaxCodeSteps(),
      mutatedInTurn: false,
      messages: [
        new HumanMessage(
          [
            "[系统通知：用户已审阅并批准 implement.md 规划文档]",
            "现在已切换至 Agent 代码实施模式（已解锁 edit_file / write_file / run_command / git_diff / update_plan 工具，无需再调用 submit_plan）。请严格按照上面确认的 `implement.md` 方案，在当前云端沙箱仓库中逐步编写和修改代码、运行必要验证，完成后使用与用户提问一致的语言输出清晰的 Markdown 总结改动内容与验证结果。",
          ].join("\n\n")
        ),
      ],
    };
  }

  if (resumeValue.action === "revise_plan") {
    const feedback =
      resumeValue.feedback?.trim() || "请进一步细化实施方案并补充关键细节。";
    return {
      decision: "revise_plan" as const,
      turnMode: "plan" as const,
      planSubmitted: false,
      planDoc: "",
      planNudgeCount: 0,
      subagentCountInTurn: 0,
      lastSummary: "",
      maxSteps: state.stepCount + DEFAULT_RESUME_EXTRA_STEPS,
      messages: [
        new HumanMessage(
          `用户审阅了 implement.md 并提出以下修改意见，请据此继续完善规划并重新调用 submit_plan 输出更新后的 implement.md：\n${feedback}`
        ),
      ],
    };
  }

  return {
    decision: "cancel_plan" as const,
    planSubmitted: false,
    messages: [
      new AIMessage(
        "已保留本次生成的 `implement.md` 规划文档，暂未修改仓库代码。需要实施时随时在对话中告诉我即可。"
      ),
    ],
  };
}

function routeAfterPlanReview(state: typeof UnifiedAgentState.State): string {
  if (state.decision === "approve_plan") return "ensure_workspace";
  if (state.decision === "revise_plan") return "ensure_workspace";
  return END;
}

// ============================================================
// 7. 代码改动收集与 Diff / PR 人工审阅节点
// ============================================================
async function collectDiffNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  let session: SandboxSession;
  let recoveredSandboxId: string | undefined;
  try {
    session = await getOrConnectSandboxSession(threadId, state.sandboxId);
  } catch (err) {
    if (!isSandboxNotFoundError(err)) throw err;
    const live = await ensureLiveSandbox(state, config, {
      forceKeepAlive: true,
      restoreDiff: true,
    });
    session = live.session;
    recoveredSandboxId = live.sandboxId;
  }

  config?.writer?.({
    type: "status",
    phase: "collecting_diff",
    message: "正在检查工作区变更并生成 Git Diff...",
  } satisfies UnifiedAgentCustomEvent);

  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const diffOpts = {
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
  };
  let snap: Awaited<ReturnType<SandboxSession["getDiffSnapshot"]>>;
  try {
    snap = await session.getDiffSnapshot(diffOpts);
  } catch (err) {
    if (!isSandboxNotFoundError(err)) throw err;
    evictSandboxSession(threadId);
    const live = await ensureLiveSandbox(state, config, {
      forceKeepAlive: true,
      restoreDiff: true,
      skipReuse: true,
    });
    session = live.session;
    recoveredSandboxId = live.sandboxId;
    snap = await session.getDiffSnapshot(diffOpts);
  }

  const hasLocalDiff =
    snap.localChangedFiles.length > 0 || Boolean(snap.localDiff.trim());
  const hasBranchDiff =
    snap.branchChangedFiles.length > 0 || Boolean(snap.branchDiff.trim());

  // 立即推送最新本地/分支双视图 Diff，保证即便 Agent 已执行 git commit / git push，侧边栏也能实时同步
  config?.writer?.({
    type: "diff_ready",
    changedFiles: snap.localChangedFiles,
    diff: snap.localDiff,
    branchChangedFiles: snap.branchChangedFiles,
    branchDiff: snap.branchDiff,
    unpushedCommitCount: snap.unpushedCommitCount,
    branchCommitCount: snap.branchCommitCount,
    workBranch: state.workBranch,
    baseBranch: state.baseBranch,
  } satisfies UnifiedAgentCustomEvent);

  let suggestedCommitMessage = "";
  const shouldGenerateCommitMsg =
    hasLocalDiff || (hasBranchDiff && state.prNumber <= 0);
  if (shouldGenerateCommitMsg) {
    config?.writer?.({
      type: "status",
      phase: "collecting_diff",
      message: "正在根据 Diff 生成符合 Angular 规范的 Commit Message...",
    } satisfies UnifiedAgentCustomEvent);

    suggestedCommitMessage = await generateAngularCommitMessage({
      model: configurable.model,
      changedFiles: hasLocalDiff
        ? snap.localChangedFiles
        : snap.branchChangedFiles,
      diff: hasLocalDiff ? snap.localDiff : snap.branchDiff,
      summary: state.lastSummary,
      turnInput: state.turnInput,
      existingPrNumber: state.prNumber > 0 ? state.prNumber : undefined,
    });

    config?.writer?.({
      type: "diff_ready",
      changedFiles: snap.localChangedFiles,
      diff: snap.localDiff,
      branchChangedFiles: snap.branchChangedFiles,
      branchDiff: snap.branchDiff,
      unpushedCommitCount: snap.unpushedCommitCount,
      branchCommitCount: snap.branchCommitCount,
      suggestedCommitMessage,
      workBranch: state.workBranch,
      baseBranch: state.baseBranch,
    } satisfies UnifiedAgentCustomEvent);
  }

  return {
    ...(recoveredSandboxId
      ? {
          sandboxId: recoveredSandboxId,
          workspaceNotedSandboxId: recoveredSandboxId,
        }
      : {}),
    changedFiles: snap.localChangedFiles,
    diff: snap.localDiff,
    branchChangedFiles: snap.branchChangedFiles,
    branchDiff: snap.branchDiff,
    unpushedCommitCount: snap.unpushedCommitCount,
    branchCommitCount: snap.branchCommitCount,
    unpushedDiff: snap.unpushedDiff,
    suggestedCommitMessage,
  };
}

function routeAfterCollectDiff(state: typeof UnifiedAgentState.State): string {
  // 仅当存在尚未提交的本地工作区改动时进入审阅提示；若 Agent 已按用户要求完成 git commit / git push，
  // 直接正常结束本轮，用户仍可随时在右侧「变更审阅」Tab 查看分支全量 Diff 并执行 Push / 创建 PR。
  if (state.changedFiles.length > 0 || Boolean(state.diff.trim())) {
    return "publish_approval";
  }
  return END;
}

function publishApprovalNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const hasGithubToken = Boolean(configurable.githubToken?.trim());

  const existingPrNumber = state.prNumber > 0 ? state.prNumber : undefined;
  const existingPrUrl = state.prUrl?.trim() || undefined;

  config?.writer?.({
    type: "status",
    phase: "awaiting_approval",
    message: existingPrNumber
      ? `代码改动已就绪，请在右侧审阅 Diff 后选择推送更新到 PR #${existingPrNumber}、继续修改或暂不推送`
      : "代码改动已就绪，请在右侧审阅 Diff 后选择创建 PR、继续修改或暂不推送",
  } satisfies UnifiedAgentCustomEvent);

  const suggestedCommitMessage =
    state.suggestedCommitMessage.trim() ||
    buildFallbackAngularCommitMessage({
      changedFiles: state.changedFiles,
      summary: state.lastSummary,
      turnInput: state.turnInput,
      existingPrNumber,
    });

  const resumeValue = interrupt<PublishInterruptPayload, PublishResumePayload>({
    kind: "publish_pr",
    repoFullName: state.repoFullName,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
    changedFiles: state.changedFiles,
    diff: state.diff,
    branchChangedFiles: state.branchChangedFiles,
    branchDiff: state.branchDiff,
    unpushedCommitCount: state.unpushedCommitCount,
    branchCommitCount: state.branchCommitCount,
    summary: state.lastSummary,
    suggestedCommitMessage,
    hasGithubToken,
    ...(existingPrNumber ? { existingPrNumber } : {}),
    ...(existingPrUrl ? { existingPrUrl } : {}),
  });

  // 运行期白名单校验：未知 action 此前会落到下方兜底的 `finish`，把待推送的改动静默丢弃。
  if (
    !(PUBLISH_APPROVAL_ACTIONS as readonly string[]).includes(
      resumeValue.action
    )
  ) {
    throw new Error(
      `收到未知的改动审批操作「${String(resumeValue.action)}」，无法继续；请刷新页面后重新审阅当前 Diff。`
    );
  }

  if (resumeValue.action === "revise") {
    const feedback = resumeValue.feedback?.trim() || "请检查当前改动并优化。";
    return {
      decision: "revise" as const,
      turnMode: "agent" as const,
      mutatedInTurn: true,
      subagentCountInTurn: 0,
      suggestedCommitMessage: "",
      lastSummary: "",
      maxSteps: state.stepCount + DEFAULT_RESUME_EXTRA_STEPS,
      messages: [
        new HumanMessage(
          `用户审阅了当前 Diff 并提出以下修改意见，请在现有工作区继续修改并验证（除非用户在意见中明确要求执行 git commit / git push，否则请保持改动在工作区未提交状态以便继续审阅）：\n${feedback}`
        ),
      ],
    };
  }

  if (resumeValue.action === "approve_pr") {
    const defaultTitle = suggestedCommitMessage;
    const defaultBody = [
      "## Summary",
      state.lastSummary || state.turnInput,
      "",
      "## Changed Files",
      ...state.changedFiles.map((f) => `- \`${f.status}\` \`${f.path}\``),
      "",
      "---",
      "_Generated by CloudForge · Cloud Coding Agent_",
    ].join("\n");

    return {
      decision: "approve_pr" as const,
      prTitle: resumeValue.prTitle?.trim() || defaultTitle,
      prBody: resumeValue.prBody?.trim() || defaultBody,
    };
  }

  return {
    decision: "finish" as const,
  };
}

function routeAfterApproval(state: typeof UnifiedAgentState.State): string {
  if (state.decision === "approve_pr") return "publish_pr";
  if (state.decision === "revise") return "ensure_workspace";
  return END;
}

async function publishPrNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const live = await ensureLiveSandbox(state, config, {
    forceKeepAlive: true,
    restoreDiff: true,
  });

  const hasPendingPatch = Boolean(
    state.unpushedDiff.trim() || state.diff.trim()
  );
  if (live.recreated && hasPendingPatch && !live.diffRestored) {
    throw new Error(
      "原云端沙箱因审阅等待时间过长已释放，自动恢复 Diff 补丁失败。请点击「继续修改」让 Agent 在新沙箱中重新应用并校验改动后再推送。"
    );
  }

  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = configurable.githubToken?.trim() || undefined;
  // 前置校验：缺少 GitHub App 写权限授权时直接给出可读中文错误，
  // 而不是让 pushBranchAndCreatePr 带着 `Authorization: Bearer undefined` 去打 GitHub API。
  if (!token) {
    throw new Error(
      "当前会话没有获得 GitHub App 写权限授权，无法推送分支或创建 PR；请重新授权具有写权限的仓库后重试。"
    );
  }
  const existingPrNumber = state.prNumber > 0 ? state.prNumber : undefined;
  const existingPrUrl = state.prUrl?.trim() || undefined;

  config?.writer?.({
    type: "status",
    phase: "publishing",
    message: existingPrNumber
      ? `正在推送新提交至分支 ${live.workBranch} 并更新 PR #${existingPrNumber}...`
      : `正在推送分支 ${live.workBranch} 并创建 GitHub PR...`,
  } satisfies UnifiedAgentCustomEvent);

  const resolvedCommitTitle =
    state.prTitle.trim() ||
    state.suggestedCommitMessage.trim() ||
    buildFallbackAngularCommitMessage({
      changedFiles: state.changedFiles,
      summary: state.lastSummary,
      turnInput: state.turnInput,
      existingPrNumber,
    });

  let activeLive = live;
  let prResult: Awaited<ReturnType<typeof pushBranchAndCreatePr>>;
  try {
    prResult = await pushBranchAndCreatePr({
      session: activeLive.session,
      repo,
      baseBranch: activeLive.baseBranch,
      workBranch: activeLive.workBranch,
      commitMessage: resolvedCommitTitle,
      prTitle: resolvedCommitTitle,
      prBody: state.prBody || state.lastSummary,
      existingPrNumber,
      existingPrUrl,
      token,
    });
  } catch (err) {
    if (!isSandboxNotFoundError(err)) throw err;
    evictSandboxSession(getThreadId(config));
    activeLive = await ensureLiveSandbox(state, config, {
      forceKeepAlive: true,
      restoreDiff: true,
      skipReuse: true,
    });
    if (activeLive.recreated && hasPendingPatch && !activeLive.diffRestored) {
      throw new Error(
        "云端沙箱连接中断，重建后自动恢复 Diff 补丁失败。请点击「继续修改」让 Agent 在新沙箱中重新校验改动后再推送。"
      );
    }
    prResult = await pushBranchAndCreatePr({
      session: activeLive.session,
      repo,
      baseBranch: activeLive.baseBranch,
      workBranch: activeLive.workBranch,
      commitMessage: resolvedCommitTitle,
      prTitle: resolvedCommitTitle,
      prBody: state.prBody || state.lastSummary,
      existingPrNumber,
      existingPrUrl,
      token,
    });
  }

  const { prUrl, prNumber, updated } = prResult;

  // 推送并创建/更新 PR 后刷新双视图 Diff：本地待提交清空，但保留分支相对主分支的全量 Diff
  let postSnap: Awaited<ReturnType<SandboxSession["getDiffSnapshot"]>> | null =
    null;
  try {
    postSnap = await activeLive.session.getDiffSnapshot({
      baseBranch: activeLive.baseBranch,
      workBranch: activeLive.workBranch,
    });
  } catch {
    // 忽略推送后的辅助刷新异常
  }

  const nextLocalFiles = postSnap?.localChangedFiles ?? [];
  const nextLocalDiff = postSnap?.localDiff ?? "";
  const nextBranchFiles =
    postSnap?.branchChangedFiles ??
    (state.branchChangedFiles.length > 0
      ? state.branchChangedFiles
      : state.changedFiles);
  const nextBranchDiff =
    postSnap?.branchDiff ?? (state.branchDiff || state.diff);
  const nextUnpushedCount = postSnap?.unpushedCommitCount ?? 0;
  const nextBranchCommitCount =
    postSnap?.branchCommitCount ?? Math.max(1, state.branchCommitCount);

  config?.writer?.({
    type: "diff_ready",
    changedFiles: nextLocalFiles,
    diff: nextLocalDiff,
    branchChangedFiles: nextBranchFiles,
    branchDiff: nextBranchDiff,
    unpushedCommitCount: nextUnpushedCount,
    branchCommitCount: nextBranchCommitCount,
    workBranch: activeLive.workBranch,
    baseBranch: activeLive.baseBranch,
  } satisfies UnifiedAgentCustomEvent);

  config?.writer?.({
    type: "pr_created",
    prUrl,
    prNumber,
    workBranch: activeLive.workBranch,
    updated,
  } satisfies UnifiedAgentCustomEvent);

  // 会话完成以 PR Merged / Closed 为准：创建或更新 PR 后保留云端沙箱，清空待提交 Diff 但保留分支全量 Diff
  return {
    sandboxId: activeLive.sandboxId,
    prUrl,
    prNumber,
    changedFiles: nextLocalFiles,
    diff: nextLocalDiff,
    branchChangedFiles: nextBranchFiles,
    branchDiff: nextBranchDiff,
    unpushedCommitCount: nextUnpushedCount,
    branchCommitCount: nextBranchCommitCount,
    unpushedDiff: postSnap?.unpushedDiff ?? "",
    messages: [
      new AIMessage({
        content: updated
          ? `已成功将最新修改推送至分支 \`${activeLive.workBranch}\` 并更新 Pull Request #${prNumber}：${prUrl}\n\n云端沙箱将继续保留，你可随时在当前会话继续修改该 PR，直至 PR 被合并或关闭。`
          : `已成功推送分支 \`${activeLive.workBranch}\` 并创建 Pull Request #${prNumber}：${prUrl}\n\n云端沙箱将继续保留，你可随时在当前会话继续修改该 PR，直至 PR 被合并或关闭。`,
        additional_kwargs: {
          // 供 hydrateCheckpointMessages 在刷新页面后重建 data-pr 卡片（PR 信息不再只存在于正文文本里）
          cloudforge_pr: {
            prUrl,
            prNumber,
            workBranch: activeLive.workBranch,
          },
        },
      }),
    ],
  };
}

const unifiedWorkflow = new StateGraph(UnifiedAgentState)
  .addNode("prepare_turn", prepareTurnNode)
  .addNode("ensure_workspace", ensureWorkspaceNode)
  .addNode("compact_context", compactContextNode)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addNode("run_subagents", runSubagentsNode)
  .addNode("ask_user", askUserNode)
  .addNode("finalize_plan", finalizePlanNode)
  .addNode("plan_review", planReviewNode)
  .addNode("collect_diff", collectDiffNode)
  .addNode("publish_approval", publishApprovalNode)
  .addNode("publish_pr", publishPrNode)
  .addEdge(START, "prepare_turn")
  .addConditionalEdges("prepare_turn", routeAfterPrepareTurn, {
    compact_context: "compact_context",
    ensure_workspace: "ensure_workspace",
  })
  .addConditionalEdges("ensure_workspace", routeAfterEnsureWorkspace, {
    compact_context: "compact_context",
    agent: "agent",
  })
  .addConditionalEdges("compact_context", routeAfterCompactContext, {
    agent: "agent",
    [END]: END,
  })
  .addConditionalEdges("agent", routeAfterAgent, {
    compact_context: "compact_context",
    tools: "tools",
    finalize_plan: "finalize_plan",
    plan_review: "plan_review",
    collect_diff: "collect_diff",
    [END]: END,
  })
  .addConditionalEdges("tools", routeAfterTools, {
    run_subagents: "run_subagents",
    ask_user: "ask_user",
    finalize_plan: "finalize_plan",
    plan_review: "plan_review",
    compact_context: "compact_context",
    agent: "agent",
  })
  .addConditionalEdges("run_subagents", routeAfterSubagents, {
    ask_user: "ask_user",
    finalize_plan: "finalize_plan",
    plan_review: "plan_review",
    compact_context: "compact_context",
    agent: "agent",
  })
  .addEdge("ask_user", "ensure_workspace")
  .addConditionalEdges("finalize_plan", routeAfterFinalizePlan, {
    plan_review: "plan_review",
    agent: "agent",
  })
  .addConditionalEdges("plan_review", routeAfterPlanReview, {
    ensure_workspace: "ensure_workspace",
    [END]: END,
  })
  .addConditionalEdges("collect_diff", routeAfterCollectDiff, {
    publish_approval: "publish_approval",
    [END]: END,
  })
  .addConditionalEdges("publish_approval", routeAfterApproval, {
    publish_pr: "publish_pr",
    ensure_workspace: "ensure_workspace",
    [END]: END,
  })
  .addEdge("publish_pr", END);

export async function getUnifiedAgentGraph() {
  const checkpointer = await getLangGraphCheckpointer();
  return unifiedWorkflow.compile({ checkpointer });
}
