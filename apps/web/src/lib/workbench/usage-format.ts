import type { CloudForgeUIMessage, UsageInfo } from "@/lib/chat/types";

export interface SessionUsageSummary {
  turnCount: number;
  llmCallCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheMissInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate?: number;
  generationDurationMs: number;
  llmTotalDurationMs: number;
  ttftMs?: number;
  outputTokensPerSec?: number;
}

export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) {
    const k = count / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  const m = count / 1_000_000;
  return `${m.toFixed(2).replace(/\.?0+$/, "")}M`;
}

export function formatExactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  return Math.round(count).toLocaleString("en-US");
}

export function resolveCacheHitRate(
  usage: UsageInfo | undefined
): number | undefined {
  if (!usage) return undefined;
  if (
    typeof usage.cacheHitRate === "number" &&
    Number.isFinite(usage.cacheHitRate) &&
    usage.cacheHitRate >= 0
  ) {
    return Math.min(1, usage.cacheHitRate);
  }
  if (
    typeof usage.cachedInputTokens === "number" &&
    Number.isFinite(usage.cachedInputTokens) &&
    usage.inputTokens > 0
  ) {
    const safeCached = Math.min(
      usage.inputTokens,
      Math.max(0, usage.cachedInputTokens)
    );
    return Math.round((safeCached / usage.inputTokens) * 10_000) / 10_000;
  }
  return undefined;
}

export function resolveOutputTokensPerSec(
  usage: UsageInfo | undefined
): number | undefined {
  if (!usage) return undefined;
  if (
    typeof usage.outputTokensPerSec === "number" &&
    Number.isFinite(usage.outputTokensPerSec) &&
    usage.outputTokensPerSec > 0
  ) {
    return usage.outputTokensPerSec;
  }
  const genMs = usage.generationDurationMs ?? 0;
  if (genMs > 0 && usage.outputTokens > 0) {
    const mainOutput = Math.max(
      0,
      usage.outputTokens - (usage.subagentOutputTokens ?? 0)
    );
    const effectiveOut = mainOutput > 0 ? mainOutput : usage.outputTokens;
    const rate = effectiveOut / (genMs / 1000);
    if (Number.isFinite(rate) && rate > 0) {
      return Math.round(rate * 10) / 10;
    }
  }
  return undefined;
}

export function formatCacheHitRate(rate: number | undefined): string | null {
  if (rate === undefined || !Number.isFinite(rate) || rate < 0) return null;
  const pct = Math.min(100, Math.max(0, rate * 100));
  if (pct === 0) return "0%";
  if (pct >= 99.95) return "100%";
  return `${pct.toFixed(1)}%`;
}

export function formatTokensPerSec(rate: number | undefined): string | null {
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return null;
  const formatted = rate >= 100 ? Math.round(rate).toString() : rate.toFixed(1);
  return `${formatted} tok/s`;
}

export function formatMetricDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) {
    return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function computeMessagesUsageSignature(
  messages: CloudForgeUIMessage[]
): string {
  const tokens: string[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    const u = msg.metadata?.usage;
    if (!u) continue;
    tokens.push(
      `${msg.id}:${u.inputTokens}:${u.cachedInputTokens ?? ""}:${u.outputTokens}:${u.generationDurationMs ?? ""}:${u.llmCallCount ?? ""}`
    );
  }
  return tokens.join("|");
}

export function aggregateSessionUsage(
  messages: CloudForgeUIMessage[]
): SessionUsageSummary | null {
  let turnCount = 0;
  let llmCallCount = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheMissInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let hasCacheStats = false;

  let timedOutputTokens = 0;
  let generationDurationMs = 0;
  let llmTotalDurationMs = 0;
  let ttftWeightedSum = 0;
  let ttftWeight = 0;

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const u = msg.metadata?.usage;
    if (!u) continue;

    const safeIn = Math.max(0, Math.floor(u.inputTokens || 0));
    const safeOut = Math.max(0, Math.floor(u.outputTokens || 0));
    const safeTotal = Math.max(0, Math.floor(u.totalTokens || safeIn + safeOut));
    if (safeIn === 0 && safeOut === 0 && safeTotal === 0) continue;

    turnCount += 1;
    inputTokens += safeIn;
    outputTokens += safeOut;
    totalTokens += safeTotal;

    if (typeof u.llmCallCount === "number" && u.llmCallCount > 0) {
      llmCallCount += Math.floor(u.llmCallCount);
    }

    if (
      typeof u.cachedInputTokens === "number" &&
      Number.isFinite(u.cachedInputTokens)
    ) {
      hasCacheStats = true;
      const safeCached = Math.min(safeIn, Math.max(0, Math.floor(u.cachedInputTokens)));
      cachedInputTokens += safeCached;
      cacheMissInputTokens +=
        typeof u.cacheMissInputTokens === "number" &&
        Number.isFinite(u.cacheMissInputTokens)
          ? Math.max(0, Math.floor(u.cacheMissInputTokens))
          : Math.max(0, safeIn - safeCached);
    } else {
      cacheMissInputTokens += safeIn;
    }

    if (
      typeof u.cacheCreationInputTokens === "number" &&
      Number.isFinite(u.cacheCreationInputTokens)
    ) {
      cacheCreationInputTokens += Math.max(0, Math.floor(u.cacheCreationInputTokens));
    }

    const genMs =
      typeof u.generationDurationMs === "number" &&
      Number.isFinite(u.generationDurationMs)
        ? Math.max(0, Math.floor(u.generationDurationMs))
        : 0;
    const totalMs =
      typeof u.llmTotalDurationMs === "number" &&
      Number.isFinite(u.llmTotalDurationMs)
        ? Math.max(0, Math.floor(u.llmTotalDurationMs))
        : genMs;

    if (genMs > 0 || totalMs > 0) {
      // 主消息的 generationDurationMs 仅统计主 Agent 解码耗时，汇总时剔除并行子代理输出以避免速率偏高
      const mainOut = Math.max(0, safeOut - Math.max(0, Math.floor(u.subagentOutputTokens || 0)));
      timedOutputTokens += mainOut > 0 ? mainOut : safeOut;
      generationDurationMs += genMs;
      llmTotalDurationMs += totalMs;
      if (typeof u.ttftMs === "number" && Number.isFinite(u.ttftMs) && u.ttftMs >= 0) {
        const w = typeof u.llmCallCount === "number" && u.llmCallCount > 0 ? Math.floor(u.llmCallCount) : 1;
        ttftWeightedSum += Math.floor(u.ttftMs) * w;
        ttftWeight += w;
      }
    }
  }

  if (turnCount === 0) {
    return null;
  }

  const cacheHitRate =
    hasCacheStats && inputTokens > 0
      ? Math.round((Math.min(inputTokens, cachedInputTokens) / inputTokens) * 10_000) /
        10_000
      : undefined;

  const effectiveMs =
    generationDurationMs >= 50
      ? generationDurationMs
      : llmTotalDurationMs > 0
        ? llmTotalDurationMs
        : generationDurationMs;
  const outputTokensPerSec =
    timedOutputTokens > 0 && effectiveMs > 0
      ? Math.round((timedOutputTokens / (effectiveMs / 1000)) * 10) / 10
      : undefined;

  const ttftMs =
    ttftWeight > 0 ? Math.round(ttftWeightedSum / ttftWeight) : undefined;

  return {
    turnCount,
    llmCallCount,
    inputTokens,
    cachedInputTokens,
    cacheMissInputTokens,
    cacheCreationInputTokens,
    outputTokens,
    totalTokens,
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    generationDurationMs,
    llmTotalDurationMs,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
  };
}
