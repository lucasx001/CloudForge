import { describe, expect, test } from "bun:test";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import {
  extractChunkText,
  extractMessageText,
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
