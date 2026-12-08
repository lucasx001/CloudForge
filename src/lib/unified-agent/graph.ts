import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  SystemMessage,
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
  cloneRepoInSandbox,
  parseGitHubRepoUrl,
  pushBranchAndCreatePr,
} from "@/lib/code-agent/github";
import {
  AskUserQuestionArgsSchema,
  SubmitPlanArgsSchema,
  UpdatePlanArgsSchema,
  createAgentTools,
  createSubmitPlanTool,
} from "@/lib/code-agent/tools";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import {
  createDeepSeekModel,
  extractMessageText,
  resolveDeepSeekModel,
} from "@/lib/llm/deepseek";
import {
  containsDsmlMarkup,
  parseDsmlToolCalls,
  stripDsmlMarkup,
} from "@/lib/llm/dsml";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  createSandboxSession,
  destroySandboxSession,
  evictSandboxSession,
  getOrConnectSandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import {
  type ChangedFileEntry,
  type SandboxSession,
  isSandboxNotFoundError,
  truncateOutput,
} from "@/lib/sandbox/types";

export type SlashCommand = "plan";
export type AgentTurnMode = "agent" | "plan";

// 按「Agent 执行轮次」计步（同一轮并行调用多个工具仅计 1 轮），可通过环境变量覆盖
export const DEFAULT_MAX_CODE_STEPS = 500;
export const DEFAULT_MAX_PLAN_STEPS = 500;
export const DEFAULT_RESUME_EXTRA_STEPS = 500;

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

export function resolveMaxCodeSteps(): number {
  return parseEnvInt(
    process.env.AGENT_MAX_CODE_STEPS,
    DEFAULT_MAX_CODE_STEPS,
    10,
    2000
  );
}

export function resolveMaxPlanSteps(): number {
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

export interface PublishInterruptPayload {
  kind: "publish_pr";
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  changedFiles: ChangedFileEntry[];
  diff: string;
  summary: string;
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

/**
 * 兼容旧版未带 `kind` 字段的检查点中断载荷（历史检查点全部为 publish_pr）
 */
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
  if (typeof record.repoFullName === "string" && "diff" in record) {
    return {
      kind: "publish_pr",
      repoFullName: record.repoFullName,
      baseBranch: typeof record.baseBranch === "string" ? record.baseBranch : "main",
      workBranch: typeof record.workBranch === "string" ? record.workBranch : "",
      changedFiles: Array.isArray(record.changedFiles)
        ? (record.changedFiles as ChangedFileEntry[])
        : [],
      diff: typeof record.diff === "string" ? record.diff : "",
      summary: typeof record.summary === "string" ? record.summary : "",
      hasGithubToken: Boolean(record.hasGithubToken),
    };
  }
  return null;
}

export interface UnifiedAgentConfigurable {
  thread_id?: string;
  model?: string;
  githubToken?: string;
  systemPrompt?: string;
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
        | "collecting_diff"
        | "awaiting_clarification"
        | "awaiting_plan_review"
        | "awaiting_approval"
        | "publishing"
        | "cleaning_up";
      message: string;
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
      workBranch: string;
      baseBranch: string;
    }
  | {
      type: "pr_created";
      prUrl: string;
      prNumber: number;
      workBranch: string;
      updated?: boolean;
    };

const ChangedFileSchema = z.object({
  status: z.string(),
  path: z.string(),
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
export const UnifiedAgentState = new StateSchema({
  messages: MessagesValue,

  // 本轮请求控制
  turnInput: z.string().default(""),
  slashCommand: z.enum(["none", "plan"]).default("none"),
  turnMode: z.enum(["agent", "plan"]).default("agent"),

  // /plan 模式产物（implement.md）
  planTitle: z.string().default(""),
  planSummary: z.string().default(""),
  planDoc: z.string().default(""),
  planSubmitted: z.boolean().default(false),
  planNudgeCount: z.number().default(0),

  // 主动提问挂起态（tools -> ask_user 节点交接）
  pendingQuestion: PendingQuestionStateSchema.nullable().default(null),

  // 云端工作区状态
  repoUrl: z.string().default(""),
  repoFullName: z.string().default(""),
  baseBranch: z.string().default(""),
  workBranch: z.string().default(""),
  sandboxId: z.string().default(""),
  sandboxRepoUrl: z.string().default(""),
  workspaceNotedSandboxId: z.string().default(""),
  stepCount: z.number().default(0),
  toolCallCount: z.number().default(0),
  maxSteps: z.number().default(DEFAULT_MAX_CODE_STEPS),
  mutatedInTurn: z.boolean().default(false),
  changedFiles: z.array(ChangedFileSchema).default(() => []),
  diff: z.string().default(""),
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

const AGENT_SYSTEM_PROMPT = [
  "你是 CloudForge，一个参考 Codex 与 Claude Code 工作方式的自主云端编程 Agent，运行在已绑定当前 GitHub 仓库的隔离 E2B 沙箱中。",
  "请始终使用清晰、准确的中文 Markdown 与用户交流。",
  "",
  "请根据用户输入的实际意图自主判断最佳工作方式（不要机械套用固定模板）：",
  "1. 纯技术问答 / 架构讨论 / 概念对比：直接用清晰简洁的中文 Markdown 回答，无需调用任何工具。",
  "2. 询问当前仓库的结构、代码逻辑、实现原理或排查问题：按需调用只读工具（list_files / search_code / read_file）查证真实代码后直接回答，不要修改任何文件。",
  "3. 明确的小 Bug 修复、文案补充或局部代码改动：先阅读相关代码确认上下文，再使用 edit_file / write_file 精准最小改动，必要时通过 run_command 验证，最后汇总结果。",
  "4. 较复杂的需求、多文件重构或新功能开发：",
  "   - 如果需求存在不明确之处、关键边界条件缺失或存在多种合理的技术/交互方案，**先调用 `ask_user_question` 主动向用户提问，并给出清晰的 A、B、C 等候选选项**，待用户反馈后再继续。",
  "   - 在动手改代码前，先调用 `update_plan` 制定简洁的分步执行计划（3~6 步），并在执行过程中随进度更新各步骤状态（pending → in_progress → completed）。",
  "   - 逐步实施代码改动，完成后运行可用的 typecheck / lint / test 验证并自检 git_diff。",
  "",
  "工程约束：",
  "- 修改任何现有文件前务必先用 read_file 核对内容；优先用 edit_file 局部修改，保持原有风格。",
  "- 不要在 run_command 中执行 `git push` 或修改远程分支——推送分支和创建 PR 会由后续人工 Diff 审阅节点安全完成。",
  "- 如果本轮只是回答问题而没有改代码，请直接回复并结束，不要做多余的文件修改。",
].join("\n");

const PLAN_MODE_SYSTEM_PROMPT = [
  "你是 CloudForge，当前正处于内置 `/plan` 任务规划模式（严格只读，禁止修改仓库源码）。",
  "请全程使用简体中文思考与输出，你的目标是深入理解用户需求与仓库现状，最终输出一份结构清晰、可直接指导实施的 `implement.md` 规划文档，供用户审阅确认后再进入编码实施阶段。",
  "",
  "工作流程：",
  "1. 立即探索：直接调用只读工具（list_files / search_code / read_file）调研仓库目录、现有架构、关键文件、依赖与代码约定。**需要探索时请直接发起工具调用，切勿仅回复一句「我将先查看仓库」而不调用工具。** 探索保持聚焦高效（通常 3~8 次关键读取即可），无需遍历无关文件。",
  "2. 主动澄清：如果需求存在任何不明确、歧义、未定义的交互细节，或有多种可行的技术实现路线需要用户拍板，**必须主动调用 `ask_user_question` 向用户提问，并给出清晰的 A、B、C 等选项**（简要说明各选项的差异与权衡），根据用户选择继续完善规划。",
  "3. 输出 `implement.md`：当信息充分、关键问题都已明确后，**必须调用 `submit_plan` 工具**提交完整的中文 Markdown `implement.md` 文档内容。",
  "",
  "`implement.md` 文档建议包含以下章节（中文 Markdown）：",
  "- `# <方案标题>`",
  "- `## 1. 背景与目标`",
  "- `## 2. 现有代码分析`（列出实际读取到的关键文件路径与现状）",
  "- `## 3. 详细实施方案`（架构设计、核心流程、关键数据结构与边界处理）",
  "- `## 4. 涉及文件与改动清单`（按文件逐一说明新增/修改点）",
  "- `## 5. 验证与测试计划`",
  "- `## 6. 风险与注意事项`",
  "",
  "重要约束：",
  "- 本模式禁止修改任何业务代码，完成规划后请务必调用 `submit_plan` 结束本轮规划并等待用户 review。",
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
 * 同时剥离历史消息中可能残留的 DeepSeek DSML 标记，避免污染后续推理；
 * 确保传给 DeepSeek / OpenAI Chat Completions API 的消息序列始终满足 tool_call_id 严格配对。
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
      const hasRawDsml = containsDsmlMarkup(rawText);

      if (toolCalls.length === 0) {
        if (hasRawDsml) {
          const cleaned = stripDsmlMarkup(rawText);
          if (cleaned) {
            sanitized.push(
              new AIMessage({
                content: cleaned,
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
        if (hasRawDsml) {
          sanitized.push(
            new AIMessage({
              content: stripDsmlMarkup(rawText),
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
        const text = stripDsmlMarkup(rawText).trim();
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
 * 当本轮工具预算耗尽、以无 tools 模式调用模型做最终总结时，
 * 将历史中的 tool_calls / ToolMessage 折叠为纯文本上下文，避免向 DeepSeek 传递无 tools schema 的 tool 角色消息而诱发 DSML 泄漏。
 */
function buildToolFreeHistory(messages: BaseMessage[]): BaseMessage[] {
  const toolMeta = new Map<string, string>();
  const flattened: BaseMessage[] = [];

  for (const msg of messages) {
    if (AIMessage.isInstance(msg)) {
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const call of toolCalls) {
        if (call.id) {
          toolMeta.set(call.id, call.name);
        }
      }
      const text = stripDsmlMarkup(extractMessageText(msg.content)).trim();
      if (text) {
        flattened.push(new AIMessage(text));
      }
      continue;
    }

    if (ToolMessage.isInstance(msg)) {
      const toolName =
        (msg.tool_call_id ? toolMeta.get(msg.tool_call_id) : undefined) ||
        msg.name ||
        "tool";
      const content = extractMessageText(msg.content).trim();
      if (!content) continue;
      const clipped =
        content.length > 2400 ? `${content.slice(0, 2400)}\n...(已截断)` : content;
      flattened.push(new HumanMessage(`[工具 ${toolName} 返回结果]\n${clipped}`));
      continue;
    }

    flattened.push(msg);
  }

  return flattened;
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
// 1. 回合初始化节点（处理普通输入或内置 /plan 命令）
// ============================================================
async function prepareTurnNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const input = state.turnInput.trim();
  const nextTurnMode: AgentTurnMode =
    state.slashCommand === "plan" ? "plan" : "agent";

  config?.writer?.({
    type: "turn_mode",
    mode: nextTurnMode,
  } satisfies UnifiedAgentCustomEvent);

  const userMessageText =
    nextTurnMode === "plan" ? `/plan ${input}` : input;

  return {
    turnMode: nextTurnMode,
    stepCount: 0,
    toolCallCount: 0,
    maxSteps:
      nextTurnMode === "plan" ? resolveMaxPlanSteps() : resolveMaxCodeSteps(),
    mutatedInTurn: false,
    planSubmitted: false,
    planNudgeCount: 0,
    pendingQuestion: null,
    decision: "pending" as const,
    lastSummary: "",
    ...(nextTurnMode === "plan"
      ? { planTitle: "", planSummary: "", planDoc: "" }
      : {}),
    ...(input ? { messages: [new HumanMessage(userMessageText)] } : {}),
  };
}

const RESTORE_PATCH_FILENAME = ".cloudforge-restore.patch";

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
    await session.writeFile(RESTORE_PATCH_FILENAME, `${normalized}\n`);
    const res = await session.exec(
      `git apply --whitespace=nowarn ${RESTORE_PATCH_FILENAME}`,
      { cwd: session.repoDir, timeoutMs: 20_000 }
    );
    return res.exitCode === 0;
  } catch {
    return false;
  } finally {
    await session
      .exec(`rm -f ${RESTORE_PATCH_FILENAME}`, {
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
  opts?: { forceKeepAlive?: boolean; restoreDiff?: boolean }
): Promise<LiveSandboxResult> {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = configurable.githubToken?.trim() || undefined;

  if (getSandboxProvider().name === "e2b") {
    getE2BApiKey();
  }

  // 1. 优先复用当前会话已初始化且存活的沙箱，同时顺延远端 E2B 超时
  if (state.sandboxId && state.sandboxRepoUrl === repo.cloneUrl) {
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

  // 2. 原沙箱不存在或已超时释放，自动重建并恢复仓库上下文
  const wasExpired = Boolean(state.sandboxId);
  config?.writer?.({
    type: "status",
    phase: "creating_sandbox",
    message: wasExpired
      ? "原云端沙箱已超时释放，正在自动重建云端 Firecracker 沙箱..."
      : "正在分配云端 Firecracker 沙箱环境...",
  } satisfies UnifiedAgentCustomEvent);

  const session = await createSandboxSession(threadId);
  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch = state.workBranch || `codex/${shortId}`;

  config?.writer?.({
    type: "status",
    phase: "cloning",
    message: wasExpired
      ? `正在重新克隆仓库 ${repo.fullName} 并恢复工作分支 ${workBranch}...`
      : `正在克隆仓库 ${repo.fullName} 并切出分支 ${workBranch}...`,
  } satisfies UnifiedAgentCustomEvent);

  const preferWorkBranch = Boolean(state.prNumber || state.prUrl);
  const { resolvedBaseBranch } = await cloneRepoInSandbox({
    session,
    repo,
    baseBranch: state.baseBranch || undefined,
    workBranch,
    preferWorkBranch,
    token,
  });

  let diffRestored = true;
  if (opts?.restoreDiff && state.diff.trim()) {
    diffRestored = await applyPatchInSandbox(session, state.diff);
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

// ============================================================
// 2. 工作区准备节点（复用已有 E2B 沙箱并续期，或在过期时自动重建）
// ============================================================
async function ensureWorkspaceNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const live = await ensureLiveSandbox(state, config, {
    forceKeepAlive: true,
    restoreDiff: true,
  });

  // 仅在首次进入会话时注入一次顶层目录概览，后续轮次或超时重建不重复注入噪声消息
  if (!state.workspaceNotedSandboxId) {
    const initialFiles = await live.session.listFiles(".", 2);
    const treePreview =
      initialFiles.length > 0
        ? initialFiles.slice(0, 80).join("\n")
        : "（仓库为空）";

    const workspaceNote = new HumanMessage(
      [
        `[云端沙箱已就绪] 仓库：${live.repoFullName}（基准分支：${live.baseBranch}，当前工作分支：${live.workBranch}）`,
        `顶层文件概览：\n${treePreview}`,
      ].join("\n\n")
    );

    return {
      repoFullName: live.repoFullName,
      baseBranch: live.baseBranch,
      workBranch: live.workBranch,
      sandboxId: live.sandboxId,
      sandboxRepoUrl: live.sandboxRepoUrl,
      workspaceNotedSandboxId: live.sandboxId,
      messages: [workspaceNote],
    };
  }

  return {
    repoFullName: live.repoFullName,
    baseBranch: live.baseBranch,
    workBranch: live.workBranch,
    sandboxId: live.sandboxId,
    sandboxRepoUrl: live.sandboxRepoUrl,
    workspaceNotedSandboxId: live.sandboxId,
  };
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
  const tools = forcePlanSubmission
    ? [createSubmitPlanTool()]
    : createAgentTools(session, state.turnMode);
  const allowedToolNames = new Set<string>(tools.map((t) => t.name));
  const shouldBindTools = forcePlanSubmission || state.stepCount < state.maxSteps;
  const resolvedModel = resolveDeepSeekModel(configurable.model);
  const baseLlm = createDeepSeekModel(resolvedModel);
  const llm = shouldBindTools ? baseLlm.bindTools(tools) : baseLlm;

  const workspacePrompt = state.repoFullName
    ? `\n\n当前云端工作区：\n- 仓库：${state.repoFullName}\n- 基准分支：${state.baseBranch || "main"}\n- 当前工作分支：${state.workBranch}\n- 本地目录：/home/user/repo`
    : "";

  const budgetPrompt = isPlanMode
    ? forcePlanSubmission
      ? `\n\n[探索轮次已达上限] 你已完成充分的代码调研，现在请立即调用 \`submit_plan\` 工具提交完整的中文 Markdown \`implement.md\` 规划文档（涵盖背景目标、现有代码分析、详细实施方案、涉及文件清单、验证与测试计划、风险与注意事项）。`
      : remainingSteps <= 3
        ? `\n\n[轮次提醒] 当前已执行 ${state.stepCount}/${state.maxSteps} 轮探索（剩余 ${remainingSteps} 轮）。请尽快收尾调研，直接调用 \`submit_plan\` 提交完整的中文 \`implement.md\` 文档。`
        : ""
    : remainingSteps === 0
      ? `\n\n[工具轮次已达上限] 当前已达到本轮工具调用上限，请不再调用任何工具，直接基于前面已读取的真实代码与执行结果，用清晰简洁的中文 Markdown 输出最终总结。`
      : remainingSteps <= 5 && state.stepCount > 0
        ? `\n\n[轮次提醒] 当前已执行 ${state.stepCount}/${state.maxSteps} 轮工具调用（剩余 ${remainingSteps} 轮）。请优先收尾核心改动、运行必要的 typecheck / test 验证并检查 git_diff，避免在上限前遗留未完成修改。`
        : "";

  const baseSystemPrompt = isPlanMode
    ? PLAN_MODE_SYSTEM_PROMPT
    : configurable.systemPrompt?.trim() || AGENT_SYSTEM_PROMPT;

  const cleanHistory = sanitizeAgentMessages(state.messages);
  const effectiveHistory = shouldBindTools
    ? cleanHistory
    : buildToolFreeHistory(cleanHistory);
  const inputMessages: BaseMessage[] = [
    new SystemMessage(baseSystemPrompt + workspacePrompt + budgetPrompt),
    ...effectiveHistory,
  ];

  const rawResponse = await llm.invoke(inputMessages, config);
  const rawContentText = extractMessageText(rawResponse.content);
  const parsedDsml = parseDsmlToolCalls(rawContentText);

  let finalMessage: AIMessage = rawResponse;
  if (parsedDsml.hasDsml) {
    const existingCalls = Array.isArray(rawResponse.tool_calls)
      ? rawResponse.tool_calls
      : [];
    const recoveredCalls = shouldBindTools
      ? parsedDsml.toolCalls.filter((call) => allowedToolNames.has(call.name))
      : [];

    finalMessage = new AIMessage({
      content: parsedDsml.cleanText,
      tool_calls: [...existingCalls, ...recoveredCalls],
      additional_kwargs: rawResponse.additional_kwargs,
      response_metadata: rawResponse.response_metadata,
      usage_metadata: rawResponse.usage_metadata,
      id: rawResponse.id,
    });
  }

  const responseText = extractMessageText(finalMessage.content).trim();
  const hasToolCalls =
    Array.isArray(finalMessage.tool_calls) &&
    finalMessage.tool_calls.length > 0;

  return {
    messages: [finalMessage],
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
  let tools = createAgentTools(session, state.turnMode);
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

  const queuedAskCallIds: string[] = [];
  const queuedQuestions: ClarificationQuestion[] = [];
  let askTitle = "";
  let askContext: string | undefined;

  for (const call of toolCalls) {
    const callId = call.id ?? crypto.randomUUID();
    const args = (call.args ?? {}) as Record<string, unknown>;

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
        state.turnInput.slice(0, 50) ||
        "执行计划";
      config?.writer?.({
        type: "plan_updated",
        title,
        steps: parsed.data.steps,
      } satisfies UnifiedAgentCustomEvent);

      const completed = parsed.data.steps.filter(
        (s) => s.status === "completed"
      ).length;
      toolMessages.push(
        new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content: `已更新任务执行计划（已完成 ${completed}/${parsed.data.steps.length} 步）。`,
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
              "提交规划失败：content 内容过短，请提供完整、结构化的中文 Markdown implement.md 规划文档（至少包含背景目标、代码现状分析、详细实施方案、涉及文件清单与验证计划）。",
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

    // 4. 常规云端沙箱工具（单次并发批次仅消耗 1 轮 stepCount，避免惩罚并行探索/编辑）
    executedSandboxToolInRound = true;
    nextToolCallCount += 1;
    if (
      call.name === "edit_file" ||
      call.name === "write_file" ||
      call.name === "run_command"
    ) {
      mutatedInTurn = true;
    }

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
            });
            session = live.session;
            recoveredSandboxId = live.sandboxId;
            tools = createAgentTools(session, state.turnMode);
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

  if (executedSandboxToolInRound) {
    nextStepCount += 1;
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
    pendingQuestion,
  };
}

function routeAfterTools(state: typeof UnifiedAgentState.State): string {
  if (state.pendingQuestion && state.pendingQuestion.callIds.length > 0) {
    return "ask_user";
  }
  if (state.turnMode === "plan" && state.planSubmitted && state.planDoc.trim()) {
    return "plan_review";
  }
  if (state.stepCount >= state.maxSteps) {
    if (state.turnMode === "plan") return "finalize_plan";
    return "agent";
  }
  return "agent";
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
    "请严格基于以上真实代码调研结果与用户澄清决策，现在直接输出完整的中文 Markdown `implement.md` 文档正文。"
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
        new HumanMessage(
          "[系统提示] 你刚才仅输出了说明文字而尚未开始探索或提交规划。请立即调用只读工具（list_files / search_code / read_file）调研仓库代码，如有不明确需求请调用 ask_user_question，信息充分后调用 submit_plan 提交完整的中文 implement.md 文档。"
        ),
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

  // 情况 3：模型已探索仓库（或达到探索步数上限）但尚未输出最终 implement.md，专门调用一次纯文本综合生成
  config?.writer?.({
    type: "status",
    phase: "planning",
    message: "正在汇总代码探索结果并生成完整的 implement.md 规划文档...",
  } satisfies UnifiedAgentCustomEvent);

  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const resolvedModel = resolveDeepSeekModel(configurable.model);
  const llm = createDeepSeekModel(resolvedModel);
  const digestPrompt = buildPlanSynthesisDigest(
    state.messages,
    state.turnInput,
    state.repoFullName
  );

  let generatedDoc = "";
  try {
    const synthResponse = await llm.invoke(
      [
        new SystemMessage(
          [
            "你是 CloudForge 资深架构师。你已经完成了对目标仓库的只读代码探索，并已收集用户的澄清选择。",
            "现在请基于提供的真实仓库目录、代码文件内容与用户确认结果，直接输出一份完整、详尽、可直接指导编码落地的中文 Markdown `implement.md` 规划文档。",
            "必须包含以下结构：",
            "- `# <方案标题>`",
            "- `## 1. 背景与目标`",
            "- `## 2. 现有代码分析`（结合实际读取到的文件路径与现状）",
            "- `## 3. 详细实施方案`（架构设计、核心流程、关键配置与示例代码）",
            "- `## 4. 涉及文件与改动清单`（明确列出新增与修改的文件路径及职责）",
            "- `## 5. 验证与测试计划`",
            "- `## 6. 风险与注意事项`",
            "请直接输出完整的 Markdown 正文，不要输出「我将开始探索」之类的开场白，不要调用任何工具。",
          ].join("\n")
        ),
        new HumanMessage(digestPrompt),
      ],
      config
    );
    generatedDoc = stripDsmlMarkup(extractMessageText(synthResponse.content)).trim();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    generatedDoc = `# ${fallbackTitle}\n\n> 生成规划文档时遇到模型调用异常：${reason}\n\n请点击「修改规划」重新生成。`;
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

  if (resumeValue.action === "approve_plan") {
    config?.writer?.({
      type: "turn_mode",
      mode: "agent",
    } satisfies UnifiedAgentCustomEvent);

    return {
      decision: "approve_plan" as const,
      turnMode: "agent" as const,
      planSubmitted: false,
      stepCount: 0,
      toolCallCount: 0,
      maxSteps: resolveMaxCodeSteps(),
      mutatedInTurn: false,
      messages: [
        new HumanMessage(
          [
            "[系统通知：用户已审阅并批准 implement.md 规划文档]",
            "现在已切换至代码实施模式。请严格按照上面确认的 `implement.md` 方案，在当前云端沙箱仓库中逐步编写和修改代码、运行必要验证，完成后用清晰的中文 Markdown 总结改动内容与验证结果。",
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

  const changedFiles = await session.getChangedFiles();
  const diff = await session.getGitDiff();

  if (changedFiles.length > 0 || diff.trim()) {
    config?.writer?.({
      type: "diff_ready",
      changedFiles,
      diff,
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
    changedFiles,
    diff,
  };
}

function routeAfterCollectDiff(state: typeof UnifiedAgentState.State): string {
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

  const resumeValue = interrupt<PublishInterruptPayload, PublishResumePayload>({
    kind: "publish_pr",
    repoFullName: state.repoFullName,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
    changedFiles: state.changedFiles,
    diff: state.diff,
    summary: state.lastSummary,
    hasGithubToken,
    ...(existingPrNumber ? { existingPrNumber } : {}),
    ...(existingPrUrl ? { existingPrUrl } : {}),
  });

  if (resumeValue.action === "revise") {
    const feedback = resumeValue.feedback?.trim() || "请检查当前改动并优化。";
    return {
      decision: "revise" as const,
      turnMode: "agent" as const,
      mutatedInTurn: true,
      maxSteps: state.stepCount + DEFAULT_RESUME_EXTRA_STEPS,
      messages: [
        new HumanMessage(
          `用户审阅了当前 Diff 并提出以下修改意见，请在现有工作区继续修改并验证：\n${feedback}`
        ),
      ],
    };
  }

  if (resumeValue.action === "approve_pr") {
    const defaultTitle = `[CloudForge] ${(state.turnInput || "Update").slice(0, 60)}`;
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

  if (live.recreated && state.diff.trim() && !live.diffRestored) {
    throw new Error(
      "原云端沙箱因审阅等待时间过长已释放，自动恢复 Diff 补丁失败。请点击「继续修改」让 Agent 在新沙箱中重新应用并校验改动后再推送。"
    );
  }

  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = configurable.githubToken?.trim() || undefined;
  const existingPrNumber = state.prNumber > 0 ? state.prNumber : undefined;
  const existingPrUrl = state.prUrl?.trim() || undefined;

  config?.writer?.({
    type: "status",
    phase: "publishing",
    message: existingPrNumber
      ? `正在推送新提交至分支 ${live.workBranch} 并更新 PR #${existingPrNumber}...`
      : `正在推送分支 ${live.workBranch} 并创建 GitHub PR...`,
  } satisfies UnifiedAgentCustomEvent);

  const { prUrl, prNumber, updated } = await pushBranchAndCreatePr({
    session: live.session,
    repo,
    baseBranch: live.baseBranch,
    workBranch: live.workBranch,
    commitMessage:
      state.prTitle ||
      (existingPrNumber
        ? `chore: update PR #${existingPrNumber}`
        : `feat: ${state.turnInput.slice(0, 60)}`),
    prTitle: state.prTitle || `[CloudForge] ${state.turnInput.slice(0, 60)}`,
    prBody: state.prBody || state.lastSummary,
    existingPrNumber,
    existingPrUrl,
    token,
  });

  config?.writer?.({
    type: "pr_created",
    prUrl,
    prNumber,
    workBranch: live.workBranch,
    updated,
  } satisfies UnifiedAgentCustomEvent);

  // 会话完成以 PR Merged / Closed 为准：创建或更新 PR 后保留云端沙箱，并清空已提交的 Diff
  return {
    sandboxId: live.sandboxId,
    prUrl,
    prNumber,
    changedFiles: [],
    diff: "",
    messages: [
      new AIMessage(
        updated
          ? `已成功将最新修改推送至分支 \`${live.workBranch}\` 并更新 Pull Request #${prNumber}：${prUrl}\n\n云端沙箱将继续保留，你可随时在当前会话继续修改该 PR，直至 PR 被合并或关闭。`
          : `已成功推送分支 \`${live.workBranch}\` 并创建 Pull Request #${prNumber}：${prUrl}\n\n云端沙箱将继续保留，你可随时在当前会话继续修改该 PR，直至 PR 被合并或关闭。`
      ),
    ],
  };
}

async function cleanupNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);

  config?.writer?.({
    type: "status",
    phase: "cleaning_up",
    message: "正在释放云端沙箱资源...",
  } satisfies UnifiedAgentCustomEvent);

  await destroySandboxSession(threadId, state.sandboxId);
  return {
    sandboxId: "",
    sandboxRepoUrl: "",
    workspaceNotedSandboxId: "",
  };
}

const unifiedWorkflow = new StateGraph(UnifiedAgentState)
  .addNode("prepare_turn", prepareTurnNode)
  .addNode("ensure_workspace", ensureWorkspaceNode)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addNode("ask_user", askUserNode)
  .addNode("finalize_plan", finalizePlanNode)
  .addNode("plan_review", planReviewNode)
  .addNode("collect_diff", collectDiffNode)
  .addNode("publish_approval", publishApprovalNode)
  .addNode("publish_pr", publishPrNode)
  .addNode("cleanup", cleanupNode)
  .addEdge(START, "prepare_turn")
  .addEdge("prepare_turn", "ensure_workspace")
  .addEdge("ensure_workspace", "agent")
  .addConditionalEdges("agent", routeAfterAgent, {
    tools: "tools",
    finalize_plan: "finalize_plan",
    plan_review: "plan_review",
    collect_diff: "collect_diff",
    [END]: END,
  })
  .addConditionalEdges("tools", routeAfterTools, {
    ask_user: "ask_user",
    finalize_plan: "finalize_plan",
    plan_review: "plan_review",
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
  .addEdge("publish_pr", END)
  .addEdge("cleanup", END);

export async function getUnifiedAgentGraph() {
  const checkpointer = await getLangGraphCheckpointer();
  return unifiedWorkflow.compile({ checkpointer });
}
