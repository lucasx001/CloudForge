import type { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import type {
  AggregatedTokenUsage,
  StepLlmTiming,
  StepTokenUsage,
} from "./types";

export const CLOUDFORGE_TIMING_METADATA_KEY = "cloudforge_timing" as const;

const MIN_GENERATION_WINDOW_MS = 50;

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

export function buildStepLlmTiming(
  startedAt: number,
  firstTokenAt: number | undefined,
  finishedAt: number
): StepLlmTiming {
  const safeStarted = Number.isFinite(startedAt) ? Math.floor(startedAt) : 0;
  const safeFinished = Number.isFinite(finishedAt)
    ? Math.max(safeStarted, Math.floor(finishedAt))
    : safeStarted;
  const totalDurationMs = Math.max(0, safeFinished - safeStarted);

  const validFirst =
    typeof firstTokenAt === "number" &&
    Number.isFinite(firstTokenAt) &&
    firstTokenAt >= safeStarted &&
    firstTokenAt <= safeFinished
      ? Math.floor(firstTokenAt)
      : undefined;

  const ttftMs =
    validFirst !== undefined
      ? Math.max(0, validFirst - safeStarted)
      : totalDurationMs;
  const rawGenMs =
    validFirst !== undefined
      ? Math.max(0, safeFinished - validFirst)
      : totalDurationMs;
  const generationDurationMs =
    rawGenMs >= MIN_GENERATION_WINDOW_MS ? rawGenMs : totalDurationMs;

  return {
    startedAt: safeStarted,
    ...(validFirst !== undefined ? { firstTokenAt: validFirst } : {}),
    finishedAt: safeFinished,
    ttftMs,
    generationDurationMs,
    totalDurationMs,
  };
}

export function extractStandardMessageTiming(
  msg: AIMessage | AIMessageChunk
): StepLlmTiming | null {
  const raw =
    (
      msg.response_metadata as
        | Record<string, unknown>
        | undefined
    )?.[CLOUDFORGE_TIMING_METADATA_KEY] ??
    (
      msg.additional_kwargs as
        | Record<string, unknown>
        | undefined
    )?.[CLOUDFORGE_TIMING_METADATA_KEY];

  if (!raw || typeof raw !== "object") {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const startedAt = toSafeNonNegativeInt(record.startedAt);
  const finishedAt = toSafeNonNegativeInt(record.finishedAt);
  const generationDurationMs = toSafeNonNegativeInt(record.generationDurationMs);
  const totalDurationMs = toSafeNonNegativeInt(record.totalDurationMs);
  const ttftMs = toSafeNonNegativeInt(record.ttftMs);
  const firstTokenAt = toSafeNonNegativeInt(record.firstTokenAt);

  if (
    generationDurationMs === undefined &&
    totalDurationMs === undefined &&
    (startedAt === undefined || finishedAt === undefined)
  ) {
    return null;
  }

  if (
    generationDurationMs !== undefined &&
    totalDurationMs !== undefined &&
    ttftMs !== undefined
  ) {
    return {
      startedAt: startedAt ?? 0,
      ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
      finishedAt: finishedAt ?? (startedAt ?? 0) + totalDurationMs,
      ttftMs,
      generationDurationMs,
      totalDurationMs,
    };
  }

  if (startedAt !== undefined && finishedAt !== undefined) {
    return buildStepLlmTiming(startedAt, firstTokenAt, finishedAt);
  }

  const safeTotal = totalDurationMs ?? generationDurationMs ?? 0;
  const safeGen = generationDurationMs ?? safeTotal;
  return {
    startedAt: startedAt ?? 0,
    ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
    finishedAt: finishedAt ?? (startedAt ?? 0) + safeTotal,
    ttftMs: ttftMs ?? Math.max(0, safeTotal - safeGen),
    generationDurationMs: safeGen,
    totalDurationMs: safeTotal,
  };
}

export function computeCacheHitRate(
  cachedInputTokens: number,
  inputTokens: number
): number | undefined {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) {
    return undefined;
  }
  const safeCached = Math.min(
    inputTokens,
    Math.max(0, Number.isFinite(cachedInputTokens) ? cachedInputTokens : 0)
  );
  return Math.round((safeCached / inputTokens) * 10_000) / 10_000;
}

export function computeOutputTokensPerSec(
  outputTokens: number,
  generationDurationMs?: number,
  llmTotalDurationMs?: number
): number | undefined {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) {
    return undefined;
  }
  const safeGen =
    typeof generationDurationMs === "number" &&
    Number.isFinite(generationDurationMs) &&
    generationDurationMs > 0
      ? generationDurationMs
      : 0;
  const safeTotal =
    typeof llmTotalDurationMs === "number" &&
    Number.isFinite(llmTotalDurationMs) &&
    llmTotalDurationMs > 0
      ? llmTotalDurationMs
      : 0;

  let effectiveMs = 0;
  if (outputTokens <= 1 && safeTotal > 0) {
    effectiveMs = safeTotal;
  } else if (safeGen >= MIN_GENERATION_WINDOW_MS) {
    effectiveMs = safeGen;
  } else if (safeTotal > 0) {
    effectiveMs = safeTotal;
  } else if (safeGen > 0) {
    effectiveMs = safeGen;
  }

  if (effectiveMs <= 0) {
    return undefined;
  }

  const rate = outputTokens / (effectiveMs / 1000);
  if (!Number.isFinite(rate) || rate <= 0) {
    return undefined;
  }
  return Math.round(rate * 10) / 10;
}

export interface UsageAccumulator {
  addStep(
    usage: StepTokenUsage,
    timing?: StepLlmTiming | null,
    dedupeKey?: string
  ): boolean;
  addAggregated(
    usage: AggregatedTokenUsage,
    opts?: { includeTiming?: boolean }
  ): void;
  snapshot(): AggregatedTokenUsage | undefined;
}

/**
 * 统一的 Token 用量、缓存命中率与输出速率累加器：
 * - 单条 Assistant 回复内多轮 LLM 调用按分子/分母分别累加再计算加权比率与吞吐速率；
 * - 并行子代理并入主消息时可传 `includeTiming: false`，仅累加 Token/缓存而保持主 Agent 速率口径纯净。
 */
export function createUsageAccumulator(): UsageAccumulator {
  let hasData = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;
  let cacheMissInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let llmCallCount = 0;

  let timedOutputTokens = 0;
  let generationDurationMs = 0;
  let llmTotalDurationMs = 0;
  let ttftMsSum = 0;
  let ttftCount = 0;

  const seenKeys = new Set<string>();

  return {
    addStep(usage, timing, dedupeKey) {
      if (dedupeKey) {
        if (seenKeys.has(dedupeKey)) {
          return false;
        }
        seenKeys.add(dedupeKey);
      }
      hasData = true;
      inputTokens += Math.max(0, Math.floor(usage.inputTokens || 0));
      outputTokens += Math.max(0, Math.floor(usage.outputTokens || 0));
      totalTokens += Math.max(0, Math.floor(usage.totalTokens || 0));
      cachedInputTokens += Math.max(0, Math.floor(usage.cachedInputTokens || 0));
      cacheMissInputTokens += Math.max(
        0,
        Math.floor(usage.cacheMissInputTokens || 0)
      );
      cacheCreationInputTokens += Math.max(
        0,
        Math.floor(usage.cacheCreationInputTokens || 0)
      );
      llmCallCount += 1;

      if (timing) {
        const genMs = Math.max(0, Math.floor(timing.generationDurationMs || 0));
        const totalMs = Math.max(0, Math.floor(timing.totalDurationMs || 0));
        const ttft = Math.max(0, Math.floor(timing.ttftMs || 0));
        if (genMs > 0 || totalMs > 0) {
          timedOutputTokens += Math.max(0, Math.floor(usage.outputTokens || 0));
          generationDurationMs += genMs;
          llmTotalDurationMs += totalMs;
          ttftMsSum += ttft;
          ttftCount += 1;
        }
      }
      return true;
    },

    addAggregated(usage, opts) {
      const safeInput = Math.max(0, Math.floor(usage.inputTokens || 0));
      const safeOutput = Math.max(0, Math.floor(usage.outputTokens || 0));
      const safeTotal = Math.max(
        0,
        Math.floor(usage.totalTokens || safeInput + safeOutput)
      );
      if (safeInput === 0 && safeOutput === 0 && safeTotal === 0) {
        return;
      }

      hasData = true;
      inputTokens += safeInput;
      outputTokens += safeOutput;
      totalTokens += safeTotal;

      const safeCached = Math.min(
        safeInput,
        Math.max(0, Math.floor(usage.cachedInputTokens || 0))
      );
      cachedInputTokens += safeCached;
      cacheMissInputTokens +=
        typeof usage.cacheMissInputTokens === "number" &&
        Number.isFinite(usage.cacheMissInputTokens)
          ? Math.max(0, Math.floor(usage.cacheMissInputTokens))
          : Math.max(0, safeInput - safeCached);
      cacheCreationInputTokens += Math.max(
        0,
        Math.floor(usage.cacheCreationInputTokens || 0)
      );

      const includeTiming = opts?.includeTiming !== false;
      if (includeTiming) {
        if (
          typeof usage.llmCallCount === "number" &&
          Number.isFinite(usage.llmCallCount) &&
          usage.llmCallCount > 0
        ) {
          llmCallCount += Math.floor(usage.llmCallCount);
        }
        const genMs =
          typeof usage.generationDurationMs === "number" &&
          Number.isFinite(usage.generationDurationMs)
            ? Math.max(0, Math.floor(usage.generationDurationMs))
            : 0;
        const totalMs =
          typeof usage.llmTotalDurationMs === "number" &&
          Number.isFinite(usage.llmTotalDurationMs)
            ? Math.max(0, Math.floor(usage.llmTotalDurationMs))
            : genMs;
        if (genMs > 0 || totalMs > 0) {
          timedOutputTokens += safeOutput;
          generationDurationMs += genMs;
          llmTotalDurationMs += totalMs;
          if (
            typeof usage.ttftMs === "number" &&
            Number.isFinite(usage.ttftMs) &&
            usage.ttftMs >= 0
          ) {
            const weight =
              typeof usage.llmCallCount === "number" && usage.llmCallCount > 0
                ? Math.floor(usage.llmCallCount)
                : 1;
            ttftMsSum += Math.floor(usage.ttftMs) * weight;
            ttftCount += weight;
          }
        }
      }
    },

    snapshot() {
      if (!hasData) {
        return undefined;
      }
      const cacheHitRate = computeCacheHitRate(cachedInputTokens, inputTokens);
      const outputTokensPerSec = computeOutputTokensPerSec(
        timedOutputTokens,
        generationDurationMs,
        llmTotalDurationMs
      );
      const avgTtftMs =
        ttftCount > 0 ? Math.round(ttftMsSum / ttftCount) : undefined;

      return {
        inputTokens,
        outputTokens,
        totalTokens,
        cachedInputTokens,
        cacheMissInputTokens,
        ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
        ...(llmCallCount > 0 ? { llmCallCount } : {}),
        ...(generationDurationMs > 0 ? { generationDurationMs } : {}),
        ...(llmTotalDurationMs > 0 ? { llmTotalDurationMs } : {}),
        ...(avgTtftMs !== undefined ? { ttftMs: avgTtftMs } : {}),
        ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
      };
    },
  };
}
