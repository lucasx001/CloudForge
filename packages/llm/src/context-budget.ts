import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { getModelContextWindow } from "./catalog";
import { extractMessageText } from "./message-utils";

/** 系统提示词与固定 12 个工具 JSON Schema 的基准 Token 开销估算 */
export const DEFAULT_BASE_OVERHEAD_TOKENS = 2_600;

/** 单张多模态图像附件在上下文中的保守 Token 估算 */
const ESTIMATED_IMAGE_BLOCK_TOKENS = 1_000;

/** 单条消息角色/结构帧头固定开销 */
const MESSAGE_FRAME_OVERHEAD_TOKENS = 6;

const DEFAULT_RESERVE_TOKENS = 20_000;
const DEFAULT_TRIGGER_RATIO = 0.8;
const DEFAULT_AUTO_KEEP_RECENT_TOKENS = 24_000;
const DEFAULT_MANUAL_KEEP_RECENT_TOKENS = 12_000;

const MIN_CONTEXT_WINDOW_TOKENS = 8_192;
const MAX_CONTEXT_WINDOW_TOKENS = 2_000_000;

const CJK_CHAR_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[_\s-]?length[_\s-]?exceeded/i,
  /maximum\s+context\s+length/i,
  /max(?:imum)?\s+(?:input\s+)?tokens?\s+(?:limit|exceeded)/i,
  /prompt\s+is\s+too\s+long/i,
  /input\s+is\s+too\s+long/i,
  /too\s+many\s+tokens/i,
  /exceeds?\s+(?:the\s+)?(?:model(?:'s)?\s+)?(?:maximum\s+)?(?:context|token)\s*(?:window|limit|length)/i,
  /token\s+count\s+exceeds/i,
  /request\s+too\s+large.*tokens?/i,
  /reduce\s+the\s+length\s+of\s+the\s+messages/i,
];

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseInt(raw?.trim() ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseClampedFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseFloat(raw?.trim() ?? "");
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/**
 * 轻量且区分中英文/代码的确定性 Token 估算器（无需引入重型 WASM/tiktoken 分词器）：
 * - CJK 字符按 ~1.5 字符 / token 估算；
 * - ASCII / 代码字符按 ~3.5 字符 / token 估算；
 * 实测与 DeepSeek / GPT BPE 分词偏差通常在 ±10% 以内，且偏向略保守以避免延迟触发。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let nonCjkCount = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (CJK_CHAR_RE.test(ch)) {
      cjkCount += 1;
    } else {
      nonCjkCount += 1;
    }
  }

  return Math.ceil(cjkCount / 1.5 + nonCjkCount / 3.5);
}

function countImageBlocks(msg: BaseMessage): number {
  let count = 0;
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (
        block &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "image_url"
      ) {
        count += 1;
      }
    }
  }
  const imageIds = msg.additional_kwargs?.cloudforge_image_attachment_ids;
  if (count === 0 && Array.isArray(imageIds)) {
    count = imageIds.length;
  }
  return count;
}

/**
 * 估算单条 LangChain BaseMessage 占用的 Token 数。
 */
export function estimateMessageTokens(
  msg: BaseMessage,
  opts?: { includeReasoning?: boolean }
): number {
  let tokens = MESSAGE_FRAME_OVERHEAD_TOKENS;

  const text = extractMessageText(msg.content);
  if (text) {
    tokens += estimateTextTokens(text);
  }

  const imageCount = countImageBlocks(msg);
  if (imageCount > 0) {
    tokens += imageCount * ESTIMATED_IMAGE_BLOCK_TOKENS;
  }

  if (AIMessage.isInstance(msg)) {
    if (opts?.includeReasoning) {
      const reasoning = msg.additional_kwargs?.reasoning_content;
      if (typeof reasoning === "string" && reasoning.length > 0) {
        tokens += estimateTextTokens(reasoning);
      }
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const call of msg.tool_calls) {
        tokens += 12;
        if (call.name) {
          tokens += estimateTextTokens(call.name);
        }
        if (call.args !== undefined) {
          try {
            tokens += estimateTextTokens(JSON.stringify(call.args));
          } catch {
            tokens += 32;
          }
        }
      }
    }
  } else if (ToolMessage.isInstance(msg)) {
    tokens += 8;
  }

  return tokens;
}

/**
 * 估算消息序列的总 Token 数。
 * `includeTailReasoning` 默认为 true：匹配 DeepSeek Thinking 协议，仅对最后一条 HumanMessage 之后的 AIMessage 计入 `reasoning_content`。
 */
export function estimateMessagesTokens(
  messages: readonly BaseMessage[],
  opts?: { includeTailReasoning?: boolean }
): number {
  if (messages.length === 0) return 0;
  const includeTailReasoning = opts?.includeTailReasoning !== false;

  let lastHumanIdx = -1;
  if (includeTailReasoning) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (HumanMessage.isInstance(messages[i])) {
        lastHumanIdx = i;
        break;
      }
    }
  }

  let total = 0;
  for (let i = 0; i < messages.length; i += 1) {
    total += estimateMessageTokens(messages[i], {
      includeReasoning: includeTailReasoning && i > lastHumanIdx,
    });
  }
  return total;
}

/**
 * 跨 Provider 识别上下文窗口溢出错误，用于触发紧急压缩兜底重试。
 */
export function isContextOverflowError(err: unknown): boolean {
  if (!err) return false;

  const candidates: string[] = [];
  if (typeof err === "string") {
    candidates.push(err);
  } else if (err instanceof Error) {
    candidates.push(err.message);
    const anyErr = err as Error & {
      code?: unknown;
      type?: unknown;
      error?: { message?: unknown; code?: unknown; type?: unknown };
      cause?: unknown;
    };
    if (typeof anyErr.code === "string") candidates.push(anyErr.code);
    if (typeof anyErr.type === "string") candidates.push(anyErr.type);
    if (anyErr.error && typeof anyErr.error === "object") {
      if (typeof anyErr.error.message === "string") {
        candidates.push(anyErr.error.message);
      }
      if (typeof anyErr.error.code === "string") {
        candidates.push(anyErr.error.code);
      }
      if (typeof anyErr.error.type === "string") {
        candidates.push(anyErr.error.type);
      }
    }
    if (anyErr.cause && anyErr.cause !== err) {
      if (isContextOverflowError(anyErr.cause)) return true;
    }
  } else if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string") candidates.push(rec.message);
    if (typeof rec.code === "string") candidates.push(rec.code);
    if (typeof rec.error === "string") candidates.push(rec.error);
  }

  const combined = candidates.join(" | ");
  if (!combined) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(combined));
}

export interface CompactionThresholds {
  contextWindow: number;
  reserveTokens: number;
  triggerRatio: number;
  /** 自动触发压缩的 Token 高水位线 */
  triggerTokens: number;
  /** 自动压缩时保留的近期原文预算 */
  autoKeepRecentTokens: number;
  /** 手动 `/compact` 时保留的近期原文预算 */
  manualKeepRecentTokens: number;
  /** 摘要模型单次输入的安全上限（防止压缩请求本身溢出） */
  summarizerInputBudgetTokens: number;
}

/**
 * 服务端解析有效上下文窗口（支持 `AGENT_CONTEXT_WINDOW_TOKENS` 全局覆写，便于本地压测与自定义网关适配）。
 */
export function resolveEffectiveContextWindow(
  modelId?: string,
  env: Record<string, string | undefined> = process.env
): number {
  const catalogWindow = getModelContextWindow(modelId);
  const overrideRaw = env.AGENT_CONTEXT_WINDOW_TOKENS?.trim();
  if (overrideRaw) {
    return parseClampedInt(
      overrideRaw,
      catalogWindow,
      MIN_CONTEXT_WINDOW_TOKENS,
      MAX_CONTEXT_WINDOW_TOKENS
    );
  }
  return catalogWindow;
}

/**
 * 计算与模型窗口自适应的压缩阈值参数（兼容 16K 压测窗口、128K DeepSeek 与 1M Gemini）：
 * - 当窗口较小（如本地压测 16K）时自动按比例收缩 reserve/keepRecent，避免预算倒挂。
 */
export function resolveCompactionThresholds(
  contextWindow: number,
  env: Record<string, string | undefined> = process.env
): CompactionThresholds {
  const safeWindow = Math.min(
    Math.max(Math.floor(contextWindow || 128_000), MIN_CONTEXT_WINDOW_TOKENS),
    MAX_CONTEXT_WINDOW_TOKENS
  );

  const defaultReserve = Math.min(
    DEFAULT_RESERVE_TOKENS,
    Math.floor(safeWindow * 0.22)
  );
  const reserveTokens = parseClampedInt(
    env.AGENT_COMPACT_RESERVE_TOKENS,
    defaultReserve,
    1_024,
    Math.floor(safeWindow * 0.45)
  );

  const triggerRatio = parseClampedFloat(
    env.AGENT_COMPACT_TRIGGER_RATIO,
    DEFAULT_TRIGGER_RATIO,
    0.5,
    0.95
  );

  const triggerByReserve = safeWindow - reserveTokens;
  const triggerByRatio = Math.floor(safeWindow * triggerRatio);
  const triggerTokens = Math.max(
    Math.floor(safeWindow * 0.45),
    Math.min(triggerByReserve, triggerByRatio)
  );

  const defaultAutoKeep = Math.min(
    DEFAULT_AUTO_KEEP_RECENT_TOKENS,
    Math.floor(triggerTokens * 0.32)
  );
  const autoKeepRecentTokens = parseClampedInt(
    env.AGENT_COMPACT_KEEP_RECENT_TOKENS,
    defaultAutoKeep,
    1_024,
    Math.floor(triggerTokens * 0.6)
  );

  const defaultManualKeep = Math.min(
    DEFAULT_MANUAL_KEEP_RECENT_TOKENS,
    Math.floor(autoKeepRecentTokens * 0.6)
  );
  const manualKeepRecentTokens = parseClampedInt(
    env.AGENT_COMPACT_MANUAL_KEEP_RECENT_TOKENS,
    defaultManualKeep,
    512,
    autoKeepRecentTokens
  );

  const summarizerInputBudgetTokens = Math.max(
    4_096,
    Math.floor(safeWindow * 0.6)
  );

  return {
    contextWindow: safeWindow,
    reserveTokens,
    triggerRatio,
    triggerTokens,
    autoKeepRecentTokens,
    manualKeepRecentTokens,
    summarizerInputBudgetTokens,
  };
}
