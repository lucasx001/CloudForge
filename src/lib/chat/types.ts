import type { UIMessage, UIMessageChunk } from "ai";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type {
  AgentInterruptPayload,
  AgentPlanStep,
  AgentResumePayload,
  AgentTurnMode,
  ClarificationQuestion,
  SlashCommand,
} from "@/lib/unified-agent/graph";

import { DEFAULT_LLM_MODEL } from "@/lib/llm/catalog";

export const DEFAULT_MODEL_LABEL = DEFAULT_LLM_MODEL;

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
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
  diff: {
    changedFiles: ChangedFileEntry[];
    diff: string;
    workBranch: string;
    baseBranch: string;
  };
  interrupt: {
    threadId: string;
    payload: AgentInterruptPayload;
  };

  // Persistent message parts (with optional id for in-place reconciliation)
  status: { phase: string; message: string };
  plan: PlanCardData;
  "plan-doc": PlanDocCardData;
  clarification: ClarificationCardData;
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
  const serialized = normalizeInlineText(JSON.stringify(args));
  return serialized === "{}" ? "" : serialized.slice(0, 100);
}
