import type { RepoContextSummary } from "@cloudforge/repo-context";
import type { UIMessage, UIMessageChunk } from "ai";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import type { SubagentRole } from "@/lib/code-agent/tools";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import type {
  AgentInterruptPayload,
  AgentPlanStep,
  AgentResumePayload,
  AgentTurnMode,
  ClarificationQuestion,
  SlashCommand,
} from "@/lib/unified-agent/graph";
import type {
  SubagentStatus,
  SubagentTraceInnerEvent,
} from "@/lib/unified-agent/subagent-graph";

import { DEFAULT_LLM_MODEL } from "@cloudforge/llm/catalog";

export const DEFAULT_MODEL_LABEL = DEFAULT_LLM_MODEL;

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt 前缀缓存命中 Token 数 */
  cachedInputTokens?: number;
  /** Prompt 前缀缓存未命中 Token 数 */
  cacheMissInputTokens?: number;
  /** Prompt 前缀缓存写入 Token 数（如适用） */
  cacheCreationInputTokens?: number;
  /** Prompt 缓存命中率（0 ~ 1 小数） */
  cacheHitRate?: number;
  /** 本条回复累计的 LLM 推理调用次数 */
  llmCallCount?: number;
  /** 累计纯解码耗时（毫秒，不含工具执行、排队与人工暂停） */
  generationDurationMs?: number;
  /** 累计 LLM 请求耗时（毫秒，含首字延迟，不含工具执行） */
  llmTotalDurationMs?: number;
  /** 首字延迟 TTFT（毫秒，多步调用时为平均值） */
  ttftMs?: number;
  /** Token 输出速率（tokens/s） */
  outputTokensPerSec?: number;
  /** 本回复派发的子代理累计输入 Token */
  subagentInputTokens?: number;
  /** 本回复派发的子代理累计缓存命中 Token */
  subagentCachedInputTokens?: number;
  /** 本回复派发的子代理累计输出 Token */
  subagentOutputTokens?: number;
}

export interface ContextStatusData {
  contextTokens: number;
  contextWindow: number;
  usageRatio: number;
  compactionCount: number;
  lastCompactedAt?: number;
  source: "usage_anchored" | "estimated";
}

export interface CompactionCardData {
  trigger: "manual" | "auto" | "overflow";
  skipped?: boolean;
  skipReason?: string;
  tokensBefore: number;
  tokensAfter: number;
  contextWindow: number;
  compactedMessageCount: number;
  keptMessageCount: number;
  summary: string;
  focusInstruction?: string;
  readFiles: string[];
  modifiedFiles: string[];
  compactionCount: number;
  compactedAt: number;
}

export interface PlanCardData {
  title: string;
  steps: AgentPlanStep[];
}

export interface PlanDocCardData {
  filename: "implement.md";
  title: string;
  summary: string;
  content: string;
}

export interface ClarificationCardData {
  title: string;
  context?: string;
  questions: ClarificationQuestion[];
  mode: AgentTurnMode;
  responseSummary?: string;
}

export interface SandboxToolOutputPayload {
  text: string;
  durationMs: number;
  step: number;
}

export interface SubagentCardData {
  subagentId: string;
  batchId: string;
  role: SubagentRole;
  title: string;
  prompt: string;
  scopePaths?: string[];
  model: string;
  status: SubagentStatus;
  stepCount: number;
  toolCallCount: number;
  currentAction?: string;
  durationMs: number;
  mutated?: boolean;
  summary?: string;
  errorText?: string;
  usage?: UsageInfo;
}

export interface SubagentTraceStreamEvent {
  subagentId: string;
  event: SubagentTraceInnerEvent;
}

export interface SubagentDetailResponse {
  meta: SubagentCardData;
  messages: CloudForgeUIMessage[];
}

export interface CloudForgeMessageMetadata {
  slashCommand?: SlashCommand;
  turnMode?: AgentTurnMode;
  model?: string;
  threadId?: string;
  usage?: UsageInfo;
  isResumeAction?: boolean;
  resumeAction?: AgentResumePayload["action"];
  attachments?: SerializedMessageAttachment[];
}

export type CloudForgeDataParts = {
  // Transient events: handled via useChat({ onData }) without persisting into message.parts
  meta: {
    threadId: string;
    model: string;
    authMode: "github_app" | "public";
  };
  "turn-mode": { mode: AgentTurnMode };
  sandbox: {
    sandboxId: string;
    repoFullName: string;
    baseBranch: string;
    workBranch: string;
  };
  "repo-context": RepoContextSummary;
  "context-status": ContextStatusData;
  diff: {
    changedFiles: ChangedFileEntry[];
    diff: string;
    branchChangedFiles?: ChangedFileEntry[];
    branchDiff?: string;
    unpushedCommitCount?: number;
    branchCommitCount?: number;
    suggestedCommitMessage?: string;
    workBranch: string;
    baseBranch: string;
  };
  interrupt: {
    threadId: string;
    payload: AgentInterruptPayload;
  };
  "subagent-trace": SubagentTraceStreamEvent;

  // Persistent message parts (with optional id for in-place reconciliation)
  status: { phase: string; message: string };
  compaction: CompactionCardData;
  plan: PlanCardData;
  "plan-doc": PlanDocCardData;
  clarification: ClarificationCardData;
  subagent: SubagentCardData;
  pr: { prUrl: string; prNumber: number; workBranch: string; updated?: boolean };
};

export type CloudForgeUIMessage = UIMessage<
  CloudForgeMessageMetadata,
  CloudForgeDataParts
>;

export type CloudForgeUIMessageChunk = UIMessageChunk<
  CloudForgeMessageMetadata,
  CloudForgeDataParts
>;

export const AGENT_UI_STREAM_KEY = "cloudforge-agent-ui" as const;

function normalizeInlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function summarizeToolArgs(
  name: string,
  args: Record<string, unknown>
): string {
  if (name === "read_file" && typeof args.path === "string") {
    const range =
      args.startLine || args.endLine
        ? ` (L${args.startLine ?? 1}-${args.endLine ?? "end"})`
        : "";
    return `${normalizeInlineText(args.path)}${range}`;
  }
  if (name === "edit_file" && typeof args.path === "string") {
    return normalizeInlineText(args.path);
  }
  if (name === "write_file" && typeof args.path === "string") {
    return normalizeInlineText(args.path);
  }
  if (name === "search_code" && typeof args.query === "string") {
    return `"${normalizeInlineText(args.query)}"`;
  }
  if (name === "run_command" && typeof args.command === "string") {
    return normalizeInlineText(args.command);
  }
  if (name === "list_files") {
    return typeof args.directory === "string"
      ? normalizeInlineText(args.directory)
      : ".";
  }
  if (name === "delegate_subagent") {
    const role = typeof args.role === "string" ? args.role : "explore";
    const title = typeof args.title === "string" ? normalizeInlineText(args.title) : "";
    return title ? `[${role}] ${title}` : `[${role}]`;
  }
  if (name === "load_skill" && typeof args.name === "string") {
    const skillName = normalizeInlineText(args.name);
    const ref =
      typeof args.reference === "string" && args.reference.trim()
        ? normalizeInlineText(args.reference)
        : "";
    return ref ? `${skillName} · ${ref}` : skillName;
  }
  const serialized = normalizeInlineText(JSON.stringify(args));
  return serialized === "{}" ? "" : serialized.slice(0, 100);
}
