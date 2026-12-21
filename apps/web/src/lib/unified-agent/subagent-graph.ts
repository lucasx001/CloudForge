import {
  AIMessage,
  AIMessageChunk,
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
} from "@langchain/langgraph";
import { z } from "zod";
import {
  type LoadedSkillResult,
  type RepoContextIndex,
  applyFileToolRepoContext,
  formatSubagentRepoContextBrief,
  loadSkillDocument,
  matchNestedInstructionsForPath,
  matchPathScopedRulesForPath,
} from "@cloudforge/repo-context";
import {
  LoadSkillArgsSchema,
  type SubagentModelTier,
  type SubagentRole,
  SubagentRoleSchema,
  createSubagentTools,
  isReadOnlySubagentRole,
} from "@/lib/code-agent/tools";
import { upsertAgentSubagent } from "@cloudforge/db";
import { getLangGraphCheckpointer } from "@cloudforge/db/checkpointer";
import { DEFAULT_LLM_MODEL } from "@cloudforge/llm/catalog";
import {
  createUsageAccumulator,
  extractMessageText,
} from "@cloudforge/llm/message-utils";
import type { AggregatedTokenUsage } from "@cloudforge/llm/types";
import {
  cleanTextAcrossProviders,
  resolveLlmModel,
  resolveLlmTarget,
} from "@cloudforge/llm/registry";
import { createSandboxRepoAdapter } from "@/lib/repo-context/sandbox-adapter";
import {
  type SandboxSession,
  isSandboxNotFoundError,
  isVirtualAttachmentPath,
  redactSecrets,
  truncateOutput,
} from "@cloudforge/sandbox/types";

export const RepoContextIndexSchema: z.ZodType<RepoContextIndex> = z.object({
  version: z.literal(1),
  discoveredAt: z.string(),
  rootInstructions: z.array(
    z.object({
      path: z.string(),
      kind: z.enum(["agents", "agents_override", "claude", "claude_local"]),
      charCount: z.number(),
      includedChars: z.number(),
      truncated: z.boolean(),
      importedPaths: z.array(z.string()),
    })
  ),
  nestedInstructions: z.array(
    z.object({
      path: z.string(),
      dir: z.string(),
      kind: z.enum(["agents", "agents_override", "claude"]),
    })
  ),
  pathScopedRules: z.array(
    z.object({
      path: z.string(),
      description: z.string().optional(),
      globs: z.array(z.string()),
    })
  ),
  skills: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      skillFile: z.string(),
      skillDir: z.string(),
      source: z.enum(["agents", "claude", "codex", "cursor"]),
      globs: z.array(z.string()),
      userInvocable: z.boolean(),
      disableModelInvocation: z.boolean(),
      realPath: z.string().optional(),
      supportingDirs: z.array(z.string()),
      supportingFileCount: z.number(),
      license: z.string().optional(),
      compatibility: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    })
  ),
  skillCatalogTruncated: z.boolean(),
  warnings: z.array(z.string()),
});

export function formatLoadedSkillOutput(result: LoadedSkillResult): string {
  if (!result.found) {
    return result.error;
  }
  const header =
    result.mode === "reference"
      ? `[Skill 参考文件] ${result.skill.name} · ${result.path}`
      : `[Skill 主文档] ${result.skill.name}（来源：${result.skill.source} · ${result.path}）`;
  const parts = [header, "", result.content];
  if (result.mode === "skill" && result.supportingFiles.length > 0) {
    const listed = result.supportingFiles
      .slice(0, 40)
      .map((f) => `- \`${f}\``)
      .join("\n");
    const extra =
      result.supportingFiles.length > 40
        ? `\n- ...（共 ${result.supportingFiles.length} 个支持文件）`
        : "";
    parts.push(
      "",
      `支持文件（可调用 \`load_skill({ name: "${result.skill.name}", reference: "<相对路径>" })\` 按需读取）：\n${listed}${extra}`
    );
  }
  return parts.join("\n");
}

export const MAX_CONCURRENT_SUBAGENTS = 3;
export const MAX_SUBAGENTS_PER_BATCH = 4;
export const DEFAULT_MAX_SUBAGENTS_PER_TURN = 6;
export const DEFAULT_SUBAGENT_MAX_STEPS = 250;
export const DEFAULT_SUBAGENT_MAX_STEPS_BY_ROLE: Record<SubagentRole, number> = {
  explore: 250,
  reviewer: 250,
  verifier: 250,
  coder: 250,
};
export const SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
export const SUBAGENT_WRITE_TIMEOUT_MS = 12 * 60 * 1000;
export const MAX_SUBAGENT_REPORT_CHARS = 12_000;
const TRACE_DELTA_FLUSH_MS = 150;

export type SubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted";

export type SubagentUsageInfo = AggregatedTokenUsage;

export type SubagentTraceInnerEvent =
  | { kind: "reasoning_delta"; delta: string }
  | { kind: "text_delta"; delta: string }
  | {
      kind: "tool_start";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
    }
  | {
      kind: "tool_end";
      callId: string;
      name: string;
      output: string;
      durationMs: number;
      isError: boolean;
    };

export type SubagentParentCustomEvent =
  | {
      type: "subagent_start";
      subagentId: string;
      batchId: string;
      role: SubagentRole;
      title: string;
      prompt: string;
      scopePaths: string[];
      model: string;
    }
  | {
      type: "subagent_progress";
      subagentId: string;
      status: "queued" | "running";
      stepCount: number;
      toolCallCount: number;
      currentAction: string;
      elapsedMs: number;
    }
  | {
      type: "subagent_trace_event";
      subagentId: string;
      event: SubagentTraceInnerEvent;
    }
  | {
      type: "subagent_end";
      subagentId: string;
      status: "completed" | "failed" | "aborted";
      stepCount: number;
      toolCallCount: number;
      durationMs: number;
      mutated: boolean;
      summary: string;
      errorText?: string;
      usage?: SubagentUsageInfo;
    };

export interface PendingSubagentCall {
  callId: string;
  role: SubagentRole;
  title: string;
  prompt: string;
  scopePaths: string[];
  modelTier?: SubagentModelTier;
  skills?: string[];
  planStepIndex?: number;
}

export type SubagentLifecycleEvent =
  | { kind: "started"; call: PendingSubagentCall }
  | {
      kind: "finished";
      call: PendingSubagentCall;
      result: SubagentExecutionResult;
    };

export interface SubagentExecutionResult {
  callId: string;
  batchId: string;
  role: SubagentRole;
  title: string;
  prompt: string;
  scopePaths: string[];
  model: string;
  status: "completed" | "failed" | "aborted";
  stepCount: number;
  maxSteps: number;
  hitStepLimit: boolean;
  toolCallCount: number;
  durationMs: number;
  mutated: boolean;
  report: string;
  summary: string;
  errorText?: string;
  usage?: SubagentUsageInfo;
}

type SubagentInternalEvent =
  | {
      type: "sub_progress";
      stepCount: number;
      toolCallCount: number;
      currentAction: string;
    }
  | {
      type: "sub_tool_start";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
      currentAction: string;
    }
  | {
      type: "sub_tool_end";
      callId: string;
      name: string;
      output: string;
      durationMs: number;
      isError: boolean;
    };

interface SubagentConfigurable {
  thread_id?: string;
  model?: string;
  ensureSandbox?: (opts?: {
    skipReuse?: boolean;
  }) => Promise<{ session: SandboxSession; sandboxId: string }>;
  getSession?: () => Promise<SandboxSession>;
}

const READ_ONLY_TOOL_NAMES = new Set([
  "list_files",
  "search_code",
  "read_file",
  "load_skill",
]);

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

export function resolveSubagentMaxSteps(role?: SubagentRole): number {
  const roleDefault = role
    ? DEFAULT_SUBAGENT_MAX_STEPS_BY_ROLE[role]
    : DEFAULT_SUBAGENT_MAX_STEPS;
  const roleEnvKey = role
    ? `SUBAGENT_MAX_STEPS_${role.toUpperCase()}`
    : undefined;
  const rawOverride =
    (roleEnvKey ? process.env[roleEnvKey] : undefined) ??
    process.env.SUBAGENT_MAX_STEPS;
  return parseEnvInt(rawOverride, roleDefault, 8, 1000);
}

export function resolveMaxSubagentsPerTurn(): number {
  return parseEnvInt(
    process.env.SUBAGENT_MAX_PER_TURN,
    DEFAULT_MAX_SUBAGENTS_PER_TURN,
    1,
    16
  );
}

export function resolveSubagentTimeoutMs(role?: SubagentRole): number {
  const defaultTimeout =
    role === "coder" || role === "verifier"
      ? SUBAGENT_WRITE_TIMEOUT_MS
      : SUBAGENT_TIMEOUT_MS;
  return parseEnvInt(
    process.env.SUBAGENT_TIMEOUT_MS,
    defaultTimeout,
    60 * 1000,
    25 * 60 * 1000
  );
}

export function buildSubagentThreadId(
  parentThreadId: string,
  subagentId: string
): string {
  return `${parentThreadId}::sub::${subagentId}`;
}

export function resolveSubagentModel(
  parentModel: string,
  role: SubagentRole,
  modelTier?: SubagentModelTier
): string {
  const effectiveTier: SubagentModelTier =
    modelTier ?? (role === "explore" ? "fast" : "inherit");
  if (effectiveTier === "fast") {
    return process.env.SUBAGENT_FAST_MODEL?.trim() || DEFAULT_LLM_MODEL;
  }
  return resolveLlmModel(parentModel);
}

function summarizeSubagentAction(
  toolName: string,
  args: Record<string, unknown>
): string {
  if (toolName === "read_file" && typeof args.path === "string") {
    return `正在读取 ${args.path}`;
  }
  if (toolName === "search_code" && typeof args.query === "string") {
    return `正在搜索 "${args.query.slice(0, 40)}"`;
  }
  if (toolName === "list_files") {
    const dir =
      typeof args.directory === "string" && args.directory.trim()
        ? args.directory.trim()
        : ".";
    return `正在列出目录 ${dir}`;
  }
  if (toolName === "edit_file" && typeof args.path === "string") {
    return `正在编辑 ${args.path}`;
  }
  if (toolName === "write_file" && typeof args.path === "string") {
    return `正在写入 ${args.path}`;
  }
  if (toolName === "run_command" && typeof args.command === "string") {
    return `正在执行 ${args.command.slice(0, 48)}`;
  }
  if (toolName === "git_diff") {
    return "正在检查 git_diff";
  }
  if (toolName === "load_skill" && typeof args.name === "string") {
    const ref =
      typeof args.reference === "string" && args.reference.trim()
        ? ` (${args.reference.trim()})`
        : "";
    return `正在加载 Skill ${args.name}${ref}`;
  }
  return `正在调用 ${toolName}`;
}

function buildCompactSummary(report: string): string {
  const cleaned = report.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";
  if (cleaned.length <= 360) return cleaned;
  return `${cleaned.slice(0, 357).trimEnd()}...`;
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("aborted")
  );
}

/**
 * 用 `git status --porcelain` 交叉确认沙箱工作区是否真的存在文件变化。
 * 用于 `run_command` 这类「可能写也可能只读」的工具（如 verifier 执行 npm install / 代码生成）：
 * 仅凭工具名无法判断是否改动了工作区，非空即视为产生了改动，避免改动被漏出审阅流。
 */
async function hasWorkingTreeChanges(
  session: SandboxSession | undefined
): Promise<boolean> {
  if (!session) return false;
  try {
    const res = await session.exec("git status --porcelain", {
      cwd: session.repoDir,
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) return false;
    return res.stdout.trim().length > 0;
  } catch {
    // 查询失败时保守返回 false，避免把错误当成本次工具调用产生的改动
    return false;
  }
}

/**
 * 兜底脱敏模式：即使某个凭证未进入 secrets 列表（例如历史残留的 GIT_CONFIG_VALUE_0、
 * 或子代理自己拼出的 basic auth 头 / GitHub token 字面量），也不允许原样进入 SSE trace。
 */
const BASIC_AUTH_HEADER_REGEX = /(AUTHORIZATION:\s*basic\s+)([A-Za-z0-9+/=]{16,})/gi;
const GITHUB_TOKEN_LITERAL_REGEX =
  /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;

function scrubSecretPatterns(text: string): string {
  return text
    .replace(BASIC_AUTH_HEADER_REGEX, "$1***REDACTED***")
    .replace(GITHUB_TOKEN_LITERAL_REGEX, "***REDACTED***");
}

const SUBAGENT_PROMPTS: Record<SubagentRole, string> = {
  explore: [
    "你是 CloudForge 的只读代码探索子代理（role: explore），由主 Agent 派发，在隔离上下文中工作，不直接面向终端用户。",
    "工作原则：",
    "1. 严格只读：仅使用 `list_files`、`search_code`、`read_file`、`load_skill` 聚焦调查分配的目标与 `scopePaths`，避免无关目录扫描。",
    "2. 遵循仓库规范：认真遵守任务说明书中的仓库规范与读取文件时注入的 `<system-reminder source=\"cloudforge-repo-context\">`；若涉及特定领域 Skill，可调用 `load_skill` 获取约定。",
    "3. 高效批量与轮次自律：单轮并发发出多个只读工具调用（如一次并行 `search_code` / `read_file` 多个文件）仅消耗 1 轮步数；先用 `search_code` 精确定位行号，再按需读取关键片段，切勿对大文件逐页通读；信息足以回答主目标时应立即收敛，不要耗尽轮次。",
    "4. 严禁臆造：所有结论必须基于实际读取到的代码文件与行号。",
    "5. 结构化输出：完成调研后直接输出紧凑、高信息密度的 Markdown 报告，包含：",
    "   - **核心结论**：直接回答主 Agent 关心的问题",
    "   - **关键文件与符号**：列出真实文件路径、关键函数/类型与行号范围",
    "   - **架构/依赖发现**：数据流、约定、约束或边界条件",
    "   - **待澄清或风险点**（如有）：若发现需求歧义或潜在隐患，明确标注交由主 Agent 决策",
  ].join("\n"),

  reviewer: [
    "你是 CloudForge 的只读代码评审子代理（role: reviewer），由主 Agent 派发，在隔离上下文中工作，不直接面向终端用户。",
    "工作原则：",
    "1. 严格只读：使用 `list_files`、`search_code`、`read_file`、`load_skill` 审查目标代码、调用链与边界条件。",
    "2. 高效批量与轮次自律：单轮尽量并发发出多个 `search_code` / `read_file` 调用（整批仅计 1 轮）；优先核查关键路径和高风险边界，避免逐页通读无关文件，留足轮次收敛输出报告。",
    "3. 对齐仓库规范：评审时务必对照任务说明书中的仓库规范、嵌套规则与匹配的 Skills（必要时调用 `load_skill` 读取具体规则）检查违规点。",
    "4. 关注真实风险：重点排查逻辑 Bug、并发竞态、空值/异常处理、类型安全、权限越界、性能瓶颈与架构一致性。",
    "5. 精准定位：每条发现必须给出确切文件路径、行号、复现/触发路径与具体修复建议。",
    "6. 输出结构化评审报告，按严重程度（高/中/低）分组，避免泛泛而谈。",
  ].join("\n"),

  verifier: [
    "你是 CloudForge 的质量验证子代理（role: verifier），由主 Agent 派发，在隔离上下文中工作，不直接面向终端用户。",
    "工作原则：",
    "1. 禁止直接修改源码文件：仅使用只读工具、`load_skill`、`git_diff` 和 `run_command` 运行 typecheck / lint / test / build 等验证命令。",
    "2. 高效验证与轮次自律：优先运行最直接的验证命令；若出现多个报错，可在同一步并行 `read_file` 定位相关报错文件（整批仅计 1 轮），快速收敛并输出根因报告。",
    "3. 遵循仓库规范：注意任务说明书与工具返回中注入的仓库约定及构建/测试命令规范。",
    "4. 禁止执行 `git push` 或破坏性清理命令。",
    "5. 若发现检查失败，阅读对应报错文件与上下文定位根因，但不要擅自改代码。",
    "6. 输出结构化验证报告：执行的命令、退出码、通过/失败汇总、报错根因定位与具体修复建议。",
  ].join("\n"),

  coder: [
    "你是 CloudForge 的子模块编码子代理（role: coder），由主 Agent 派发，在隔离上下文中工作，不直接面向终端用户。",
    "工作原则：",
    "1. 先读后改：修改任何文件前必须先用 `read_file` 核对精确上下文；优先用 `edit_file` 做精准局部修改。",
    "2. 高效批量与轮次自律：调研阶段单轮并发调用多个 `read_file` / `search_code`（整批仅计 1 轮）；修改多个独立文件时也可同轮提交多个 `edit_file`；务必为最终局部验证留出足够轮次。",
    "3. 严格遵循仓库规范与 Skills：编码前检查任务说明书中的建议 Skills 并调用 `load_skill` 加载对应规范；编辑时若收到 `<system-reminder source=\"cloudforge-repo-context\">`，立即核对并使代码完全符合。",
    "4. 严格收敛范围：仅实现分配给你的子任务与 `scopePaths` 范围内的改动，不越界重构无关代码。",
    "5. 禁止执行 `git push` 或提交 PR（交由主 Agent 与用户审阅流程统一处理）。",
    "6. 自检质量：改动完成后视情况运行局部 typecheck/测试并检查 `git_diff`。",
    "7. 输出精炼的结构化实施报告：已修改/新增文件清单、核心改动摘要、验证结果以及仍需主 Agent 衔接的接口或遗留项。",
  ].join("\n"),
};

const SubagentState = new StateSchema({
  messages: MessagesValue,
  subagentId: z.string().default(""),
  parentThreadId: z.string().default(""),
  role: SubagentRoleSchema.default("explore"),
  title: z.string().default(""),
  prompt: z.string().default(""),
  scopePaths: z.array(z.string()).default(() => []),
  repoContext: RepoContextIndexSchema.nullable().default(null),
  repoContextDigest: z.string().default(""),
  parentLoadedSkills: z.array(z.string()).default(() => []),
  requestedSkills: z.array(z.string()).default(() => []),
  loadedSkillNames: z.array(z.string()).default(() => []),
  injectedInstructionPaths: z.array(z.string()).default(() => []),
  hintedSkillNames: z.array(z.string()).default(() => []),
  repoFullName: z.string().default(""),
  baseBranch: z.string().default(""),
  workBranch: z.string().default(""),
  sandboxId: z.string().default(""),
  stepCount: z.number().default(0),
  toolCallCount: z.number().default(0),
  maxSteps: z.number().default(DEFAULT_SUBAGENT_MAX_STEPS),
  hitStepLimit: z.boolean().default(false),
  mutated: z.boolean().default(false),
  finalReport: z.string().default(""),
});

function sanitizeSubagentMessages(messages: BaseMessage[]): BaseMessage[] {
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

      if (toolCalls.length === 0) {
        if (cleanedText !== rawText) {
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
        sanitized.push(msg);
      } else if (cleanedText.trim()) {
        sanitized.push(new AIMessage(cleanedText.trim()));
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

function appendSubagentTailReminder(
  messages: BaseMessage[],
  reminderText: string
): BaseMessage[] {
  const trimmed = reminderText.trim();
  if (!trimmed || messages.length === 0) return messages;
  const block = `<system-reminder>\n${trimmed}\n</system-reminder>`;
  const lastIdx = messages.length - 1;
  const last = messages[lastIdx];

  if (ToolMessage.isInstance(last)) {
    const prev = extractMessageText(last.content);
    return [
      ...messages.slice(0, lastIdx),
      new ToolMessage({
        tool_call_id: last.tool_call_id,
        name: last.name,
        content: prev ? `${prev}\n\n${block}` : block,
        additional_kwargs: last.additional_kwargs,
        response_metadata: last.response_metadata,
        id: last.id,
      }),
    ];
  }

  if (HumanMessage.isInstance(last)) {
    const prev = extractMessageText(last.content);
    return [
      ...messages.slice(0, lastIdx),
      new HumanMessage({
        content: prev ? `${prev}\n\n${block}` : block,
        additional_kwargs: last.additional_kwargs,
        response_metadata: last.response_metadata,
        id: last.id,
      }),
    ];
  }

  return [
    ...messages,
    new HumanMessage({
      content: `[系统提示]\n${block}`,
      additional_kwargs: { cloudforge_internal: true },
    }),
  ];
}

async function subPrepareNode(
  state: typeof SubagentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as SubagentConfigurable;
  const scopeRules: Array<{ path: string; content: string }> = [];
  const injectedPaths: string[] = [];
  const scopeFilePreview: string[] = [];

  if (configurable.getSession) {
    try {
      const session = await configurable.getSession();

      // 预扫描聚焦目录（或仓库顶层）文件概览，省去子代理首轮盲目 list_files 的探索步数
      const previewSet = new Set<string>();
      const maxPreviewFiles = 60;
      const targetDirs =
        state.scopePaths.length > 0 ? state.scopePaths.slice(0, 4) : ["."];
      const previewDepth = state.scopePaths.length > 0 ? 3 : 2;
      const listedGroups = await Promise.all(
        targetDirs.map((dir) =>
          session.listFiles(dir, previewDepth).catch(() => [] as string[])
        )
      );
      for (const files of listedGroups) {
        for (const f of files) {
          if (previewSet.size >= maxPreviewFiles) break;
          previewSet.add(f);
        }
        if (previewSet.size >= maxPreviewFiles) break;
      }
      scopeFilePreview.push(...previewSet);

      if (state.repoContext && state.scopePaths.length > 0) {
        const adapter = createSandboxRepoAdapter(session);
        const seenPaths = new Set<string>();
        const matchedPaths: string[] = [];

        for (const scopePath of state.scopePaths) {
          const nested = matchNestedInstructionsForPath(
            state.repoContext,
            scopePath,
            seenPaths
          );
          for (const n of nested) {
            seenPaths.add(n.path);
            matchedPaths.push(n.path);
          }
          const rules = matchPathScopedRulesForPath(
            state.repoContext,
            scopePath,
            seenPaths
          );
          for (const r of rules) {
            seenPaths.add(r.path);
            matchedPaths.push(r.path);
          }
        }

        let remainingChars = 6_000;
        for (const p of matchedPaths) {
          if (remainingChars <= 0) break;
          const raw = await adapter.readFile(p);
          if (!raw || !raw.trim()) continue;
          const trimmed = raw.trim();
          const capped =
            trimmed.length > remainingChars
              ? `${trimmed.slice(0, remainingChars)}\n\n...（已截断，完整内容请用 read_file 读取 ${p}）`
              : trimmed;
          remainingChars -= capped.length;
          scopeRules.push({ path: p, content: capped });
          injectedPaths.push(p);
        }
      }
    } catch {
      // 子代理预加载作用域规则/目录预览失败时静默降级，不阻塞任务执行
    }
  }

  const repoBrief = state.repoContext
    ? formatSubagentRepoContextBrief({
        index: state.repoContext,
        rootDigest: state.repoContextDigest,
        parentLoadedSkills: state.parentLoadedSkills,
        requestedSkills: state.requestedSkills,
        scopeRules,
        maxRootChars: 12_000,
      })
    : "";

  const briefLines = [
    `[子代理任务说明书]`,
    `- 角色：${state.role}`,
    `- 标题：${state.title}`,
    `- 工具轮次预算：最多 ${state.maxSteps} 轮（单轮并发调用多个只读工具仅消耗 1 轮，请批量读取并及时收敛）`,
    ...(state.repoFullName ? [`- 仓库：${state.repoFullName}`] : []),
    ...(state.baseBranch ? [`- 基准分支：${state.baseBranch}`] : []),
    ...(state.workBranch ? [`- 当前工作分支：${state.workBranch}`] : []),
    ...(state.scopePaths.length > 0
      ? [`- 建议聚焦路径：\n${state.scopePaths.map((p) => `  - ${p}`).join("\n")}`]
      : []),
    ...(scopeFilePreview.length > 0
      ? [
          `- 作用域文件概览（已预扫描，可直接按需 search_code / read_file）：\n${scopeFilePreview.join("\n")}`,
        ]
      : []),
    ...(repoBrief ? ["", repoBrief] : []),
    "",
    "### 任务要求",
    state.prompt.trim(),
  ];

  return {
    stepCount: 0,
    toolCallCount: 0,
    hitStepLimit: false,
    mutated: false,
    finalReport: "",
    loadedSkillNames: Array.from(new Set(state.parentLoadedSkills)),
    injectedInstructionPaths: injectedPaths,
    hintedSkillNames: [],
    messages: [
      new HumanMessage({
        content: briefLines.join("\n"),
        additional_kwargs: {
          cloudforge_internal: true,
          cloudforge_subagent_brief: true,
        },
      }),
    ],
  };
}

async function subAgentNode(
  state: typeof SubagentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as SubagentConfigurable;
  const session = configurable.getSession
    ? await configurable.getSession()
    : undefined;
  const tools = createSubagentTools(state.role, session, {
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
  });

  const remainingSteps = Math.max(0, state.maxSteps - state.stepCount);
  const disableToolCalls = remainingSteps === 0;
  const { provider, modelId } = resolveLlmTarget(configurable.model);

  config?.writer?.({
    type: "sub_progress",
    stepCount: state.stepCount,
    toolCallCount: state.toolCallCount,
    currentAction:
      state.stepCount === 0
        ? "正在分析子任务目标..."
        : disableToolCalls
          ? "正在整理最终报告..."
          : `正在推理下一步（第 ${state.stepCount}/${state.maxSteps} 轮）...`,
  } satisfies SubagentInternalEvent);

  const earlyWarnRemaining = Math.min(
    25,
    Math.max(6, Math.floor(state.maxSteps * 0.1))
  );
  const tailReminder = disableToolCalls
    ? "[子代理轮次已达上限] 请不再调用任何工具，直接基于已获取的真实代码与执行结果，输出结构化、高信息密度的最终 Markdown 报告给主 Agent，并在末尾明确列出尚未核验或未完成的遗留项（如有）。"
    : remainingSteps === 3 && state.stepCount > 0
      ? `[收尾提醒] 仅剩 ${remainingSteps} 轮工具调用，请立即完成最后关键核验并准备输出结构化最终报告。`
      : state.maxSteps >= 16 &&
          remainingSteps === earlyWarnRemaining &&
          state.stepCount > 0
        ? `[预算提醒] 当前已用 ${state.stepCount}/${state.maxSteps} 轮（剩余 ${remainingSteps} 轮）。请聚焦核心目标、停止扩展次要支线并善用单轮并行只读调用；若是编码任务请开始收尾修改并执行关键验证。`
        : "";

  const cleanHistory = sanitizeSubagentMessages(state.messages);
  const effectiveHistory = tailReminder
    ? appendSubagentTailReminder(cleanHistory, tailReminder)
    : cleanHistory;

  const finalMessage = await provider.invoke({
    model: modelId,
    systemPrompt: SUBAGENT_PROMPTS[state.role],
    messages: effectiveHistory,
    tools,
    toolChoice: disableToolCalls ? "none" : "auto",
    cacheKey: `${state.repoFullName || state.parentThreadId}:sub:${state.role}`,
    config,
  });

  const responseText = cleanTextAcrossProviders(
    extractMessageText(finalMessage.content)
  ).trim();
  const hasToolCalls =
    Array.isArray(finalMessage.tool_calls) &&
    finalMessage.tool_calls.length > 0;

  return {
    messages: [finalMessage],
    ...(disableToolCalls ? { hitStepLimit: true } : {}),
    ...(!hasToolCalls && responseText ? { finalReport: responseText } : {}),
  };
}

function routeAfterSubAgent(state: typeof SubagentState.State): string {
  const lastMessage = state.messages[state.messages.length - 1];
  if (
    lastMessage &&
    AIMessage.isInstance(lastMessage) &&
    Array.isArray(lastMessage.tool_calls) &&
    lastMessage.tool_calls.length > 0 &&
    state.stepCount < state.maxSteps
  ) {
    return "sub_tools";
  }
  return "sub_finalize";
}

async function subToolsNode(
  state: typeof SubagentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as SubagentConfigurable;
  let session = configurable.getSession
    ? await configurable.getSession()
    : undefined;
  let sandboxId = state.sandboxId;
  let tools = createSubagentTools(state.role, session, {
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
  });
  let toolMap = new Map<string, StructuredToolInterface>(
    tools.map((t) => [t.name, t])
  );

  const lastMessage = state.messages[state.messages.length - 1];
  const toolCalls =
    lastMessage && AIMessage.isInstance(lastMessage)
      ? (lastMessage.tool_calls ?? [])
      : [];

  let nextToolCallCount = state.toolCallCount;
  let mutated = state.mutated;
  const loadedSkillSet = new Set<string>(state.loadedSkillNames);
  const injectedPathSet = new Set<string>(state.injectedInstructionPaths);
  const hintedSkillSet = new Set<string>(state.hintedSkillNames);
  // 批次级同步认领集合：在并发 Promise.all 执行前同步登记，防止同轮重复注入同一规则/Skill
  const claimedPaths = new Set<string>();
  const claimedSkills = new Set<string>();

  const executeOneCall = async (
    call: (typeof toolCalls)[number],
    stepIndex: number
  ): Promise<ToolMessage> => {
    const callId = call.id ?? crypto.randomUUID();
    const args = (call.args ?? {}) as Record<string, unknown>;
    const actionLabel = summarizeSubagentAction(call.name, args);

    if (call.name === "load_skill") {
      config?.writer?.({
        type: "sub_tool_start",
        callId,
        name: call.name,
        args,
        step: stepIndex,
        currentAction: actionLabel,
      } satisfies SubagentInternalEvent);

      const startedAt = Date.now();
      let output = "";
      let isError = false;
      const parsed = LoadSkillArgsSchema.safeParse(args);
      if (!parsed.success) {
        output = `参数错误：${parsed.error.message}`;
        isError = true;
      } else if (!session) {
        output = "当前子代理上下文未绑定活跃沙箱，无法加载 Skill。";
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
            loadedSkillSet.add(loaded.skill.name);
            claimedSkills.add(`load:${loaded.skill.name.toLowerCase()}`);
          }
        } catch (err) {
          output = `加载 Skill 异常：${err instanceof Error ? err.message : String(err)}`;
          isError = true;
        }
      }

      const durationMs = Date.now() - startedAt;
      const safeOutput = truncateOutput(output);

      config?.writer?.({
        type: "sub_tool_end",
        callId,
        name: call.name,
        output: safeOutput,
        durationMs,
        isError,
      } satisfies SubagentInternalEvent);

      return new ToolMessage({
        tool_call_id: callId,
        name: call.name,
        content: safeOutput,
      });
    }

    config?.writer?.({
      type: "sub_tool_start",
      callId,
      name: call.name,
      args,
      step: stepIndex,
      currentAction: actionLabel,
    } satisfies SubagentInternalEvent);

    const startedAt = Date.now();
    let matchedTool = toolMap.get(call.name);
    let output = "";
    let isError = false;

    if (!matchedTool) {
      output = `当前子代理角色（${state.role}）不可用工具：${call.name}`;
      isError = true;
    } else {
      try {
        const rawResult = await matchedTool.invoke(args, config);
        output =
          typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
      } catch (err) {
        if (isSandboxNotFoundError(err) && configurable.ensureSandbox) {
          try {
            const recovered = await configurable.ensureSandbox({
              skipReuse: true,
            });
            session = recovered.session;
            sandboxId = recovered.sandboxId;
            tools = createSubagentTools(state.role, session, {
              baseBranch: state.baseBranch,
              workBranch: state.workBranch,
            });
            toolMap = new Map<string, StructuredToolInterface>(
              tools.map((t) => [t.name, t])
            );
            matchedTool = toolMap.get(call.name);
            if (matchedTool) {
              const retryRes = await matchedTool.invoke(args, config);
              output =
                typeof retryRes === "string"
                  ? retryRes
                  : JSON.stringify(retryRes);
            } else {
              output = `当前子代理角色（${state.role}）不可用工具：${call.name}`;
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

    // CRITICAL P0 顺序：先向 UI 发送干净的 sub_tool_end，再追加 repo-context 提醒到 ToolMessage（避免提醒被 UI 泄露或被截断）
    config?.writer?.({
      type: "sub_tool_end",
      callId,
      name: call.name,
      output: safeOutput,
      durationMs,
      isError,
    } satisfies SubagentInternalEvent);

    // 工具「成功返回」后才置位 mutated：工具失败或被守卫拒绝不应算作产生了改动。
    // - 写工具（edit_file / write_file）仅 coder 角色可用；
    // - run_command 可能是 verifier 执行的 npm install / 代码生成等真实写操作，
    //   用 `git status --porcelain` 交叉确认工作区是否真的变化，避免改动漏出审阅流。
    if (!isError) {
      if (
        (call.name === "edit_file" || call.name === "write_file") &&
        state.role === "coder"
      ) {
        mutated = true;
      } else if (
        call.name === "run_command" &&
        session &&
        (await hasWorkingTreeChanges(session))
      ) {
        mutated = true;
      }
    }

    let toolMessageContent = safeOutput;
    if (
      !isError &&
      session &&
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
        if (hookRes.reminder) {
          toolMessageContent = `${safeOutput}\n\n${hookRes.reminder}`;
        }
      } catch (hookErr) {
        console.warn("[subToolsNode] applyFileToolRepoContext failed:", hookErr);
      }
    }

    return new ToolMessage({
      tool_call_id: callId,
      name: call.name,
      content: toolMessageContent,
    });
  };

  // 全批次均为只读工具时并发执行，显著缩短 explore / reviewer 调研耗时；含写/命令工具时顺序执行
  const allReadOnly =
    toolCalls.length > 1 &&
    toolCalls.every((call) => READ_ONLY_TOOL_NAMES.has(call.name));

  let toolMessages: ToolMessage[];
  if (allReadOnly) {
    const startBase = nextToolCallCount;
    nextToolCallCount += toolCalls.length;
    toolMessages = await Promise.all(
      toolCalls.map((call, idx) => executeOneCall(call, startBase + idx + 1))
    );
  } else {
    toolMessages = [];
    for (const call of toolCalls) {
      nextToolCallCount += 1;
      const msg = await executeOneCall(call, nextToolCallCount);
      toolMessages.push(msg);
    }
  }

  return {
    messages: toolMessages,
    sandboxId,
    stepCount: state.stepCount + 1,
    toolCallCount: nextToolCallCount,
    mutated,
    loadedSkillNames: Array.from(loadedSkillSet),
    injectedInstructionPaths: Array.from(injectedPathSet),
    hintedSkillNames: Array.from(hintedSkillSet),
  };
}

async function subFinalizeNode(
  state: typeof SubagentState.State,
  config?: LangGraphRunnableConfig
) {
  let report = state.finalReport.trim();
  if (!report) {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const msg = state.messages[i];
      if (AIMessage.isInstance(msg)) {
        const text = cleanTextAcrossProviders(
          extractMessageText(msg.content)
        ).trim();
        if (text) {
          report = text;
          break;
        }
      }
    }
  }

  if (report.length < 20) {
    const configurable = (config?.configurable ?? {}) as SubagentConfigurable;
    const { provider, modelId } = resolveLlmTarget(configurable.model);
    const cleanHistory = sanitizeSubagentMessages(state.messages);
    const synthHistory = appendSubagentTailReminder(
      cleanHistory,
      "请直接基于前面的工具调用结果，输出紧凑、结构化的 Markdown 最终报告（不再调用任何工具）。"
    );
    try {
      const synthMsg = await provider.invoke({
        model: modelId,
        systemPrompt: SUBAGENT_PROMPTS[state.role],
        messages: synthHistory,
        tools: createSubagentTools(state.role),
        toolChoice: "none",
        cacheKey: `${state.repoFullName || state.parentThreadId}:sub:${state.role}`,
        config,
      });
      const synthText = cleanTextAcrossProviders(
        extractMessageText(synthMsg.content)
      ).trim();
      if (synthText) {
        return {
          finalReport: synthText,
          messages: [synthMsg],
        };
      }
    } catch {
      // 回落使用已有内容
    }
  }

  return {
    finalReport: report || "子代理已完成执行，但未返回详细正文。",
  };
}

const subagentWorkflow = new StateGraph(SubagentState)
  .addNode("sub_prepare", subPrepareNode)
  .addNode("sub_agent", subAgentNode)
  .addNode("sub_tools", subToolsNode)
  .addNode("sub_finalize", subFinalizeNode)
  .addEdge(START, "sub_prepare")
  .addEdge("sub_prepare", "sub_agent")
  .addConditionalEdges("sub_agent", routeAfterSubAgent, {
    sub_tools: "sub_tools",
    sub_finalize: "sub_finalize",
  })
  .addEdge("sub_tools", "sub_agent")
  .addEdge("sub_finalize", END);

export async function getSubagentGraph() {
  const checkpointer = await getLangGraphCheckpointer();
  return subagentWorkflow.compile({ checkpointer });
}

export interface RunSubagentBatchParams {
  calls: PendingSubagentCall[];
  parentThreadId: string;
  parentRunId?: string;
  parentModel: string;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  initialSandboxId: string;
  repoContext?: RepoContextIndex | null;
  repoContextDigest?: string;
  parentLoadedSkills?: string[];
  getSession: () => Promise<SandboxSession>;
  ensureSandbox: (opts?: {
    skipReuse?: boolean;
  }) => Promise<{ session: SandboxSession; sandboxId: string }>;
  parentWriter?: (event: SubagentParentCustomEvent) => void;
  onSubagentStateChange?: (event: SubagentLifecycleEvent) => void;
  signal?: AbortSignal;
  secrets?: Array<string | undefined>;
}

async function runSingleSubagent(params: {
  call: PendingSubagentCall;
  batchId: string;
  parentThreadId: string;
  parentRunId?: string;
  parentModel: string;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  initialSandboxId: string;
  repoContext?: RepoContextIndex | null;
  repoContextDigest?: string;
  parentLoadedSkills?: string[];
  getSession: () => Promise<SandboxSession>;
  ensureSandbox: (opts?: {
    skipReuse?: boolean;
  }) => Promise<{ session: SandboxSession; sandboxId: string }>;
  parentWriter?: (event: SubagentParentCustomEvent) => void;
  onSubagentStateChange?: (event: SubagentLifecycleEvent) => void;
  signal?: AbortSignal;
  secrets: Array<string | undefined>;
}): Promise<{ result: SubagentExecutionResult; recoveredSandboxId?: string }> {
  const { call, batchId, parentThreadId, parentRunId, parentWriter, secrets } =
    params;
  const subagentId = call.callId;
  const subThreadId = buildSubagentThreadId(parentThreadId, subagentId);
  const subModel = resolveSubagentModel(
    params.parentModel,
    call.role,
    call.modelTier
  );
  const { provider, modelId } = resolveLlmTarget(subModel);
  const maxSteps = resolveSubagentMaxSteps(call.role);
  const timeoutMs = resolveSubagentTimeoutMs(call.role);
  const timeoutMinutes = Math.round(timeoutMs / 60_000);
  const startedAt = Date.now();

  let stepCount = 0;
  let toolCallCount = 0;
  let hitStepLimit = false;
  let mutated = false;
  let finalReport = "";
  let recoveredSandboxId: string | undefined;
  const usageAccumulator = createUsageAccumulator();

  const redact = (value: string) =>
    scrubSecretPatterns(redactSecrets(value, secrets));

  // 逐字段递归脱敏（不使用 JSON.stringify 往返：secret 里含引号时会被转义，导致字面量匹配失败）
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(
        value as Record<string, unknown>
      )) {
        out[key] = redactValue(nested);
      }
      return out;
    }
    return value;
  };

  const redactArgs = (
    args: Record<string, unknown>
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args ?? {})) {
      out[key] = redactValue(value);
    }
    return out;
  };

  const emitProgress = (currentAction: string) => {
    parentWriter?.({
      type: "subagent_progress",
      subagentId,
      status: "running",
      stepCount,
      toolCallCount,
      currentAction: redact(currentAction),
      elapsedMs: Date.now() - startedAt,
    });
  };

  // 每路子代理独立流解析器 + 150ms 节流增量缓冲，杜绝多并发流式输出串台或刷爆单流
  const streamParser = provider.createStreamParser();
  let pendingReasoning = "";
  let pendingText = "";
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const flushTraceDeltas = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingReasoning) {
      const delta = redact(pendingReasoning);
      pendingReasoning = "";
      if (delta) {
        parentWriter?.({
          type: "subagent_trace_event",
          subagentId,
          event: { kind: "reasoning_delta", delta },
        });
      }
    }
    if (pendingText) {
      const delta = redact(pendingText);
      pendingText = "";
      if (delta) {
        parentWriter?.({
          type: "subagent_trace_event",
          subagentId,
          event: { kind: "text_delta", delta },
        });
      }
    }
  };

  const scheduleTraceFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(flushTraceDeltas, TRACE_DELTA_FLUSH_MS);
  };

  const subAbort = new AbortController();
  let timedOut = false;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    subAbort.abort(new Error(`子代理执行超时（已达 ${timeoutMinutes} 分钟上限）`));
  }, timeoutMs);

  const onParentAbort = () => {
    subAbort.abort(params.signal?.reason ?? new Error("Aborted"));
  };
  if (params.signal?.aborted) {
    onParentAbort();
  } else {
    params.signal?.addEventListener("abort", onParentAbort, { once: true });
  }

  const wrappedEnsureSandbox = async (opts?: { skipReuse?: boolean }) => {
    const res = await params.ensureSandbox(opts);
    if (res.sandboxId && res.sandboxId !== params.initialSandboxId) {
      recoveredSandboxId = res.sandboxId;
    }
    return res;
  };

  emitProgress("正在启动子代理...");
  params.onSubagentStateChange?.({ kind: "started", call });
  await upsertAgentSubagent({
    id: subagentId,
    threadId: parentThreadId,
    parentRunId,
    batchId,
    role: call.role,
    title: call.title,
    prompt: call.prompt,
    scopePaths: call.scopePaths,
    model: modelId,
    status: "running",
  }).catch(() => {});

  try {
    if (subAbort.signal.aborted) {
      throw new Error(
        timedOut ? `子代理执行超时（${timeoutMinutes} 分钟）` : "Aborted"
      );
    }

    const subGraph = await getSubagentGraph();
    const subStream = await subGraph.stream(
      {
        subagentId,
        parentThreadId,
        role: call.role,
        title: call.title,
        prompt: call.prompt,
        scopePaths: call.scopePaths,
        repoContext: params.repoContext ?? null,
        repoContextDigest: params.repoContextDigest ?? "",
        parentLoadedSkills: params.parentLoadedSkills ?? [],
        requestedSkills: call.skills ?? [],
        repoFullName: params.repoFullName,
        baseBranch: params.baseBranch,
        workBranch: params.workBranch,
        sandboxId: params.initialSandboxId,
        maxSteps,
      },
      {
        configurable: {
          thread_id: subThreadId,
          model: modelId,
          getSession: params.getSession,
          ensureSandbox: wrappedEnsureSandbox,
        } satisfies SubagentConfigurable,
        recursionLimit: Math.max(100, maxSteps * 2 + 50),
        streamMode: ["custom", "messages", "updates"],
        signal: subAbort.signal,
      }
    );

    for await (const [mode, payload] of subStream) {
      if (subAbort.signal.aborted) break;

      if (mode === "custom") {
        const ev = payload as SubagentInternalEvent;
        if (ev.type === "sub_progress") {
          stepCount = ev.stepCount;
          toolCallCount = ev.toolCallCount;
          emitProgress(ev.currentAction);
        } else if (ev.type === "sub_tool_start") {
          flushTraceDeltas();
          toolCallCount = Math.max(toolCallCount, ev.step);
          emitProgress(ev.currentAction);
          parentWriter?.({
            type: "subagent_trace_event",
            subagentId,
            event: {
              kind: "tool_start",
              callId: ev.callId,
              name: ev.name,
              args: redactArgs(ev.args),
              step: ev.step,
            },
          });
        } else if (ev.type === "sub_tool_end") {
          parentWriter?.({
            type: "subagent_trace_event",
            subagentId,
            event: {
              kind: "tool_end",
              callId: ev.callId,
              name: ev.name,
              output: redact(ev.output),
              durationMs: ev.durationMs,
              isError: ev.isError,
            },
          });
        }
        continue;
      }

      if (mode === "messages") {
        const [chunk, metadata] = payload;
        if (!AIMessageChunk.isInstance(chunk)) continue;

        const stepUsage = provider.extractMessageUsage(chunk);
        if (stepUsage) {
          const stepTiming = provider.extractMessageTiming(chunk);
          usageAccumulator.addStep(stepUsage, stepTiming);
        }

        const node =
          metadata && typeof metadata.langgraph_node === "string"
            ? metadata.langgraph_node
            : "";
        if (node === "sub_agent" || node === "sub_finalize") {
          const { reasoningDelta, textDelta } = streamParser.pushChunk(chunk);
          if (reasoningDelta) {
            pendingReasoning += reasoningDelta;
            scheduleTraceFlush();
          }
          if (textDelta) {
            pendingText += textDelta;
            scheduleTraceFlush();
          }
        }
        continue;
      }

      if (mode === "updates" && payload && typeof payload === "object") {
        const rec = payload as Record<string, Record<string, unknown>>;
        const agentUpdate = rec.sub_agent;
        if (agentUpdate && agentUpdate.hitStepLimit === true) {
          hitStepLimit = true;
        }
        const toolsUpdate = rec.sub_tools;
        if (toolsUpdate) {
          if (typeof toolsUpdate.stepCount === "number") {
            stepCount = toolsUpdate.stepCount;
          }
          if (typeof toolsUpdate.toolCallCount === "number") {
            toolCallCount = toolsUpdate.toolCallCount;
          }
          if (toolsUpdate.mutated === true) {
            mutated = true;
          }
        }
        const finalizeUpdate = rec.sub_finalize;
        if (finalizeUpdate && typeof finalizeUpdate.finalReport === "string") {
          finalReport = finalizeUpdate.finalReport;
        }
      }
    }

    const trailing = streamParser.flush();
    if (trailing.reasoningDelta) pendingReasoning += trailing.reasoningDelta;
    if (trailing.textDelta) pendingText += trailing.textDelta;
    flushTraceDeltas();

    if (params.signal?.aborted) {
      throw new Error("Aborted");
    }
    if (timedOut) {
      throw new Error(`子代理执行超时（已达 ${timeoutMinutes} 分钟上限）`);
    }

    const safeReport = redact(finalReport.trim() || "子代理已完成执行。");
    const clippedReport =
      safeReport.length > MAX_SUBAGENT_REPORT_CHARS
        ? `${safeReport.slice(0, MAX_SUBAGENT_REPORT_CHARS)}\n\n...(子代理报告已截断，完整轨迹可在右侧「子任务」抽屉查看)`
        : safeReport;
    const summary = buildCompactSummary(clippedReport);
    const durationMs = Date.now() - startedAt;
    const finalUsage = usageAccumulator.snapshot();

    await upsertAgentSubagent({
      id: subagentId,
      threadId: parentThreadId,
      parentRunId,
      batchId,
      role: call.role,
      title: call.title,
      prompt: call.prompt,
      scopePaths: call.scopePaths,
      model: modelId,
      status: "completed",
      stepCount,
      toolCallCount,
      mutated,
      durationMs,
      inputTokens: finalUsage?.inputTokens ?? 0,
      cachedInputTokens: finalUsage?.cachedInputTokens ?? 0,
      outputTokens: finalUsage?.outputTokens ?? 0,
      generationDurationMs: finalUsage?.generationDurationMs ?? 0,
      ttftMs: finalUsage?.ttftMs ?? 0,
      summary,
      finishedAt: Date.now(),
    }).catch(() => {});

    parentWriter?.({
      type: "subagent_end",
      subagentId,
      status: "completed",
      stepCount,
      toolCallCount,
      durationMs,
      mutated,
      summary,
      ...(finalUsage ? { usage: finalUsage } : {}),
    });

    const result: SubagentExecutionResult = {
      callId: subagentId,
      batchId,
      role: call.role,
      title: call.title,
      prompt: call.prompt,
      scopePaths: call.scopePaths,
      model: modelId,
      status: "completed",
      stepCount,
      maxSteps,
      hitStepLimit,
      toolCallCount,
      durationMs,
      mutated,
      report: clippedReport,
      summary,
      ...(finalUsage ? { usage: finalUsage } : {}),
    };
    params.onSubagentStateChange?.({ kind: "finished", call, result });

    return {
      recoveredSandboxId,
      result,
    };
  } catch (err) {
    flushTraceDeltas();
    const durationMs = Date.now() - startedAt;
    const isAborted =
      Boolean(params.signal?.aborted) || (!timedOut && isAbortError(err));
    const status: "failed" | "aborted" = isAborted ? "aborted" : "failed";
    const errorText = redact(
      isAborted
        ? "用户已中止当前执行"
        : err instanceof Error
          ? err.message
          : "子代理执行失败"
    );

    const finalUsage = usageAccumulator.snapshot();

    await upsertAgentSubagent({
      id: subagentId,
      threadId: parentThreadId,
      parentRunId,
      batchId,
      role: call.role,
      title: call.title,
      prompt: call.prompt,
      scopePaths: call.scopePaths,
      model: modelId,
      status,
      stepCount,
      toolCallCount,
      mutated,
      durationMs,
      inputTokens: finalUsage?.inputTokens ?? 0,
      cachedInputTokens: finalUsage?.cachedInputTokens ?? 0,
      outputTokens: finalUsage?.outputTokens ?? 0,
      generationDurationMs: finalUsage?.generationDurationMs ?? 0,
      ttftMs: finalUsage?.ttftMs ?? 0,
      errorText,
      finishedAt: Date.now(),
    }).catch(() => {});

    parentWriter?.({
      type: "subagent_end",
      subagentId,
      status,
      stepCount,
      toolCallCount,
      durationMs,
      mutated,
      summary: "",
      errorText,
      ...(finalUsage ? { usage: finalUsage } : {}),
    });

    const result: SubagentExecutionResult = {
      callId: subagentId,
      batchId,
      role: call.role,
      title: call.title,
      prompt: call.prompt,
      scopePaths: call.scopePaths,
      model: modelId,
      status,
      stepCount,
      maxSteps,
      hitStepLimit,
      toolCallCount,
      durationMs,
      mutated,
      report: `子代理 [${call.role}]「${call.title}」执行${status === "aborted" ? "已中止" : "失败"}：${errorText}`,
      summary: "",
      errorText,
      ...(finalUsage ? { usage: finalUsage } : {}),
    };
    params.onSubagentStateChange?.({ kind: "finished", call, result });

    return {
      recoveredSandboxId,
      result,
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    params.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function runSubagentBatch(
  params: RunSubagentBatchParams
): Promise<{
  batchId: string;
  results: SubagentExecutionResult[];
  recoveredSandboxId?: string;
}> {
  const batchId = crypto.randomUUID();
  const secrets = params.secrets ?? [];
  const resultsById = new Map<string, SubagentExecutionResult>();
  let recoveredSandboxId: string | undefined;

  // 1. 立即发射全部子任务的初始排队卡片并写入元数据表，前端第一时间可见并行组
  await Promise.allSettled(
    params.calls.map((call) => {
      const resolvedModel = resolveSubagentModel(
        params.parentModel,
        call.role,
        call.modelTier
      );
      params.parentWriter?.({
        type: "subagent_start",
        subagentId: call.callId,
        batchId,
        role: call.role,
        title: call.title,
        prompt: call.prompt,
        scopePaths: call.scopePaths,
        model: resolvedModel,
      });
      return upsertAgentSubagent({
        id: call.callId,
        threadId: params.parentThreadId,
        parentRunId: params.parentRunId,
        batchId,
        role: call.role,
        title: call.title,
        prompt: call.prompt,
        scopePaths: call.scopePaths,
        model: resolvedModel,
        status: "queued",
      });
    })
  );

  // 2. 只读子代理先进入受控并发池（≤3），写/验证子代理随后串行执行以杜绝文件写竞态与脏读
  const readOnlyCalls = params.calls.filter((c) =>
    isReadOnlySubagentRole(c.role)
  );
  const sequentialCalls = params.calls.filter(
    (c) => !isReadOnlySubagentRole(c.role)
  );

  const executeCall = async (call: PendingSubagentCall) => {
    const out = await runSingleSubagent({
      call,
      batchId,
      parentThreadId: params.parentThreadId,
      parentRunId: params.parentRunId,
      parentModel: params.parentModel,
      repoFullName: params.repoFullName,
      baseBranch: params.baseBranch,
      workBranch: params.workBranch,
      initialSandboxId: params.initialSandboxId,
      repoContext: params.repoContext,
      repoContextDigest: params.repoContextDigest,
      parentLoadedSkills: params.parentLoadedSkills,
      getSession: params.getSession,
      ensureSandbox: params.ensureSandbox,
      parentWriter: params.parentWriter,
      onSubagentStateChange: params.onSubagentStateChange,
      signal: params.signal,
      secrets,
    });
    if (out.recoveredSandboxId) {
      recoveredSandboxId = out.recoveredSandboxId;
    }
    resultsById.set(call.callId, out.result);
  };

  if (readOnlyCalls.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(MAX_CONCURRENT_SUBAGENTS, readOnlyCalls.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < readOnlyCalls.length) {
          const next = readOnlyCalls[cursor];
          cursor += 1;
          if (!next) break;
          await executeCall(next);
        }
      })
    );
  }

  for (const call of sequentialCalls) {
    await executeCall(call);
  }

  const orderedResults = params.calls
    .map((c) => resultsById.get(c.callId))
    .filter((r): r is SubagentExecutionResult => Boolean(r));

  return {
    batchId,
    results: orderedResults,
    recoveredSandboxId,
  };
}
