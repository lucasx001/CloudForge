import type { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import type { StepTokenUsage } from "@/lib/llm/types";

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (
        block &&
        typeof block === "object" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        return block.text;
      }
      return "";
    })
    .join("");
}

export function extractChunkText(chunk: AIMessageChunk): string {
  return extractMessageText(chunk.content);
}

function toSafeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/**
 * 厂商无关的 Token 用量与前缀缓存命中提取器：
 * - 兼容 LangChain 标准 `usage_metadata.input_token_details.cache_read` / `cache_creation`
 * - 兼容 DeepSeek 原生 `response_metadata.usage.prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 * - 兼容 OpenAI / Gemini `response_metadata.usage.prompt_tokens_details.cached_tokens`
 */
export function extractStandardMessageUsage(
  msg: AIMessage | AIMessageChunk
): StepTokenUsage | null {
  const um = msg.usage_metadata;
  const rawUsage = (
    msg.response_metadata as
      | {
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
            prompt_cache_hit_tokens?: number;
            prompt_cache_miss_tokens?: number;
            prompt_tokens_details?: {
              cached_tokens?: number;
              cache_write_tokens?: number;
            };
          };
        }
      | undefined
  )?.usage;

  const inputTokens =
    toSafeNonNegativeInt(um?.input_tokens) ??
    toSafeNonNegativeInt(rawUsage?.prompt_tokens);
  const outputTokens =
    toSafeNonNegativeInt(um?.output_tokens) ??
    toSafeNonNegativeInt(rawUsage?.completion_tokens);
  const totalTokens =
    toSafeNonNegativeInt(um?.total_tokens) ??
    toSafeNonNegativeInt(rawUsage?.total_tokens) ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return null;
  }

  const safeInput = inputTokens ?? 0;
  const safeOutput = outputTokens ?? 0;
  const safeTotal = totalTokens ?? safeInput + safeOutput;

  const cachedInputTokens = Math.min(
    safeInput,
    toSafeNonNegativeInt(um?.input_token_details?.cache_read) ??
      toSafeNonNegativeInt(rawUsage?.prompt_cache_hit_tokens) ??
      toSafeNonNegativeInt(rawUsage?.prompt_tokens_details?.cached_tokens) ??
      0
  );

  const cacheCreationInputTokens =
    toSafeNonNegativeInt(um?.input_token_details?.cache_creation) ??
    toSafeNonNegativeInt(rawUsage?.prompt_tokens_details?.cache_write_tokens) ??
    0;

  const cacheMissInputTokens =
    toSafeNonNegativeInt(rawUsage?.prompt_cache_miss_tokens) ??
    Math.max(0, safeInput - cachedInputTokens);

  return {
    inputTokens: safeInput,
    cachedInputTokens,
    cacheMissInputTokens,
    cacheCreationInputTokens,
    outputTokens: safeOutput,
    totalTokens: safeTotal,
  };
}
