import { describe, expect, it } from "bun:test";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { getModelContextWindow } from "./catalog";
import {
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  isContextOverflowError,
  resolveCompactionThresholds,
  resolveEffectiveContextWindow,
} from "./context-budget";

describe("catalog context window", () => {
  it("returns 128k for default deepseek models", () => {
    expect(getModelContextWindow("deepseek-flash")).toBe(128_000);
    expect(getModelContextWindow("deepseek-v4-pro")).toBe(128_000);
    expect(getModelContextWindow("deepseek/deepseek-flash")).toBe(128_000);
    expect(getModelContextWindow("")).toBe(128_000);
  });

  it("infers larger windows for future providers", () => {
    expect(getModelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(getModelContextWindow("claude-sonnet-4-5")).toBe(200_000);
  });
});

describe("estimateTextTokens & estimateMessageTokens", () => {
  it("estimates CJK denser than ASCII code", () => {
    const cjk = "你好世界上下文压缩测试"; // 11 CJK chars -> ~8 tokens
    const ascii = "hello world context compaction test"; // 35 ASCII -> ~10 tokens
    expect(estimateTextTokens(cjk)).toBeGreaterThanOrEqual(7);
    expect(estimateTextTokens(ascii)).toBeGreaterThanOrEqual(9);
    expect(estimateTextTokens("")).toBe(0);
  });

  it("accounts for tool_calls, tool results, images and tail reasoning", () => {
    const h1 = new HumanMessage("先读取文件");
    const aiOld = new AIMessage({
      content: "好的",
      additional_kwargs: { reasoning_content: "很长的一段历史思考内容".repeat(40) },
    });
    const h2 = new HumanMessage({
      content: "继续分析图片",
      additional_kwargs: { cloudforge_image_attachment_ids: ["img1", "img2"] },
    });
    const aiCur = new AIMessage({
      content: "",
      tool_calls: [{ id: "c1", name: "read_file", args: { path: "src/app.ts" } }],
      additional_kwargs: { reasoning_content: "当前回合的思考过程".repeat(20) },
    });
    const toolRes = new ToolMessage({
      tool_call_id: "c1",
      name: "read_file",
      content: "const x = 1;\n".repeat(30),
    });

    // Image attachments contribute ~2000 tokens
    expect(estimateMessageTokens(h2)).toBeGreaterThan(2_000);
    // Tail reasoning is included only for aiCur (after last HumanMessage h2), not aiOld
    const total = estimateMessagesTokens([h1, aiOld, h2, aiCur, toolRes]);
    const withoutTailReasoning = estimateMessagesTokens(
      [h1, aiOld, h2, aiCur, toolRes],
      { includeTailReasoning: false }
    );
    expect(total).toBeGreaterThan(withoutTailReasoning + 80);
  });
});

describe("isContextOverflowError", () => {
  it("matches common provider overflow errors", () => {
    expect(
      isContextOverflowError(
        new Error("400 This model's maximum context length is 131072 tokens")
      )
    ).toBe(true);
    expect(
      isContextOverflowError({ code: "context_length_exceeded" })
    ).toBe(true);
    expect(
      isContextOverflowError(new Error("prompt is too long: 150000 tokens"))
    ).toBe(true);
    expect(
      isContextOverflowError(new Error("ECONNRESET network timeout"))
    ).toBe(false);
  });
});

describe("resolveCompactionThresholds", () => {
  it("computes 128k defaults cleanly", () => {
    const t = resolveCompactionThresholds(128_000, {});
    expect(t.contextWindow).toBe(128_000);
    expect(t.triggerTokens).toBe(102_400); // min(128k - 20k, 128k * 0.8)
    expect(t.autoKeepRecentTokens).toBe(24_000);
    expect(t.manualKeepRecentTokens).toBe(12_000);
  });

  it("scales down gracefully for small 16k test windows", () => {
    const win = resolveEffectiveContextWindow("deepseek-flash", {
      AGENT_CONTEXT_WINDOW_TOKENS: "16000",
    });
    expect(win).toBe(16_000);
    const t = resolveCompactionThresholds(win, {});
    expect(t.triggerTokens).toBeLessThan(16_000);
    expect(t.autoKeepRecentTokens).toBeLessThan(t.triggerTokens);
    expect(t.manualKeepRecentTokens).toBeLessThanOrEqual(t.autoKeepRecentTokens);
  });
});
