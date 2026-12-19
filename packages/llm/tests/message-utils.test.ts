import { describe, expect, test } from "bun:test";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import {
  CLOUDFORGE_TIMING_METADATA_KEY,
  buildStepLlmTiming,
  computeCacheHitRate,
  computeOutputTokensPerSec,
  createUsageAccumulator,
  extractChunkText,
  extractMessageText,
  extractStandardMessageTiming,
  extractStandardMessageUsage,
} from "../src/message-utils";

describe("extractMessageText", () => {
  test("extracts string content verbatim", () => {
    expect(extractMessageText("hello world")).toBe("hello world");
    expect(extractMessageText("")).toBe("");
  });

  test("concatenates string and text blocks from content arrays", () => {
    const content = [
      "part1-",
      { type: "text", text: "part2-" },
      { type: "image_url", image_url: "https://example.com/a.png" },
      { text: "part3" },
      null,
      123,
      { text: 456 },
    ];
    expect(extractMessageText(content)).toBe("part1-part2-part3");
  });

  test("returns empty string for non-string non-array inputs", () => {
    expect(extractMessageText(null)).toBe("");
    expect(extractMessageText(undefined)).toBe("");
    expect(extractMessageText(42)).toBe("");
    expect(extractMessageText({ text: "not-an-array" })).toBe("");
  });

  test("extractChunkText reads AIMessageChunk content", () => {
    const chunk = new AIMessageChunk({
      content: [{ type: "text", text: "streamed" }],
    });
    expect(extractChunkText(chunk)).toBe("streamed");
  });
});

describe("extractStandardMessageUsage", () => {
  test("returns null when message carries no usage metadata", () => {
    const msg = new AIMessage({ content: "hi" });
    expect(extractStandardMessageUsage(msg)).toBeNull();
  });

  test("extracts LangChain usage_metadata including cache read/creation", () => {
    const msg = new AIMessage({
      content: "ok",
      usage_metadata: {
        input_tokens: 100,
        output_tokens: 25,
        total_tokens: 125,
        input_token_details: {
          cache_read: 60,
          cache_creation: 15,
        },
      },
    });
    expect(extractStandardMessageUsage(msg)).toEqual({
      inputTokens: 100,
      cachedInputTokens: 60,
      cacheMissInputTokens: 40,
      cacheCreationInputTokens: 15,
      outputTokens: 25,
      totalTokens: 125,
    });
  });

  test("extracts DeepSeek native response_metadata.usage cache hit/miss tokens", () => {
    const msg = new AIMessage({
      content: "ok",
      response_metadata: {
        usage: {
          prompt_tokens: 200,
          completion_tokens: 50,
          prompt_cache_hit_tokens: 150,
          prompt_cache_miss_tokens: 50,
        },
      },
    });
    expect(extractStandardMessageUsage(msg)).toEqual({
      inputTokens: 200,
      cachedInputTokens: 150,
      cacheMissInputTokens: 50,
      cacheCreationInputTokens: 0,
      outputTokens: 50,
      totalTokens: 250,
    });
  });

  test("extracts OpenAI/Gemini prompt_tokens_details and clamps cached tokens to input", () => {
    const msg = new AIMessage({
      content: "ok",
      response_metadata: {
        usage: {
          prompt_tokens: 80,
          completion_tokens: 20,
          total_tokens: 100,
          prompt_tokens_details: {
            cached_tokens: 999,
            cache_write_tokens: 10,
          },
        },
      },
    });
    expect(extractStandardMessageUsage(msg)).toEqual({
      inputTokens: 80,
      cachedInputTokens: 80,
      cacheMissInputTokens: 0,
      cacheCreationInputTokens: 10,
      outputTokens: 20,
      totalTokens: 100,
    });
  });
});

describe("timing & UsageAccumulator", () => {
  test("buildStepLlmTiming computes ttft and decode duration accurately", () => {
    const timing = buildStepLlmTiming(1_000, 1_600, 3_600);
    expect(timing).toEqual({
      startedAt: 1_000,
      firstTokenAt: 1_600,
      finishedAt: 3_600,
      ttftMs: 600,
      generationDurationMs: 2_000,
      totalDurationMs: 2_600,
    });
  });

  test("buildStepLlmTiming falls back to totalDurationMs when decode window < 50ms", () => {
    const timing = buildStepLlmTiming(1_000, 1_480, 1_500);
    expect(timing.ttftMs).toBe(480);
    expect(timing.generationDurationMs).toBe(500);
    expect(timing.totalDurationMs).toBe(500);
  });

  test("extractStandardMessageTiming reads cloudforge_timing from response_metadata", () => {
    const timing = buildStepLlmTiming(10_000, 10_500, 12_500);
    const msg = new AIMessage({
      content: "done",
      response_metadata: {
        [CLOUDFORGE_TIMING_METADATA_KEY]: timing,
      },
    });
    expect(extractStandardMessageTiming(msg)).toEqual(timing);
  });

  test("computeCacheHitRate and computeOutputTokensPerSec handle edge cases", () => {
    expect(computeCacheHitRate(0, 0)).toBeUndefined();
    expect(computeCacheHitRate(850, 1000)).toBe(0.85);
    expect(computeCacheHitRate(1200, 1000)).toBe(1);

    expect(computeOutputTokensPerSec(0, 1000)).toBeUndefined();
    expect(computeOutputTokensPerSec(100, 2000)).toBe(50);
    expect(computeOutputTokensPerSec(1, 10, 500)).toBe(2);
  });

  test("createUsageAccumulator aggregates weighted cache hit rate and decode TPS across steps and subagents", () => {
    const acc = createUsageAccumulator();
    expect(acc.snapshot()).toBeUndefined();

    // Step 1: cold prompt (1000 in, 200 cached), 100 out in 2s decode (TTFT 500ms)
    expect(
      acc.addStep(
        {
          inputTokens: 1000,
          cachedInputTokens: 200,
          cacheMissInputTokens: 800,
          cacheCreationInputTokens: 0,
          outputTokens: 100,
          totalTokens: 1100,
        },
        buildStepLlmTiming(1000, 1500, 3500),
        "step-1"
      )
    ).toBe(true);

    // Duplicate dedupeKey is ignored
    expect(
      acc.addStep(
        {
          inputTokens: 9999,
          cachedInputTokens: 0,
          cacheMissInputTokens: 9999,
          cacheCreationInputTokens: 0,
          outputTokens: 999,
          totalTokens: 10998,
        },
        buildStepLlmTiming(1000, 1500, 3500),
        "step-1"
      )
    ).toBe(false);

    // Step 2: warm cache (3000 in, 2800 cached), 200 out in 3s decode (TTFT 300ms)
    acc.addStep(
      {
        inputTokens: 3000,
        cachedInputTokens: 2800,
        cacheMissInputTokens: 200,
        cacheCreationInputTokens: 0,
        outputTokens: 200,
        totalTokens: 3200,
      },
      buildStepLlmTiming(5000, 5300, 8300),
      "step-2"
    );

    // Parallel subagent merged with includeTiming: false should update token & cache stats without distorting main TPS
    acc.addAggregated(
      {
        inputTokens: 1000,
        cachedInputTokens: 500,
        cacheMissInputTokens: 500,
        outputTokens: 500,
        totalTokens: 1500,
        generationDurationMs: 1000,
        llmTotalDurationMs: 1200,
      },
      { includeTiming: false }
    );

    const snap = acc.snapshot();
    expect(snap).toBeDefined();
    // Total input = 1000 + 3000 + 1000 = 5000; cached = 200 + 2800 + 500 = 3500 => 70%
    expect(snap?.inputTokens).toBe(5000);
    expect(snap?.cachedInputTokens).toBe(3500);
    expect(snap?.cacheHitRate).toBe(0.7);
    expect(snap?.outputTokens).toBe(800);
    expect(snap?.totalTokens).toBe(5800);
    expect(snap?.llmCallCount).toBe(2);
    // Main timed output = 100 + 200 = 300 over 2000 + 3000 = 5000ms => 60.0 tok/s
    expect(snap?.generationDurationMs).toBe(5000);
    expect(snap?.outputTokensPerSec).toBe(60);
    // Average TTFT = (500 + 300) / 2 = 400ms
    expect(snap?.ttftMs).toBe(400);
  });
});
