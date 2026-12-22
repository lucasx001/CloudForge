/// <reference types="bun" />
import { describe, expect, it } from "bun:test";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import {
  type CompactionState,
  buildRehydratedPrefix,
  chunkSerializedEntries,
  estimateEffectiveContextStatus,
  extractDeterministicFileLists,
  findCompactionCutPoint,
  projectMessagesForLlm,
  serializeMessagesForCompaction,
} from "./compaction";

function makeToolRound(
  idPrefix: string,
  toolName: string,
  path: string,
  outputRepeat = 10
) {
  const ai = new AIMessage({
    id: `${idPrefix}-ai`,
    content: "",
    tool_calls: [{ id: `${idPrefix}-call`, name: toolName, args: { path } }],
  });
  const tool = new ToolMessage({
    id: `${idPrefix}-tool`,
    tool_call_id: `${idPrefix}-call`,
    name: toolName,
    content: `line content for ${path}\n`.repeat(outputRepeat),
  });
  return [ai, tool] as const;
}

describe("findCompactionCutPoint", () => {
  it("never splits AIMessage(tool_calls) from its ToolMessage", () => {
    const m0 = new HumanMessage({ id: "u1", content: "分析仓库" });
    const [a1, t1] = makeToolRound("r1", "read_file", "src/a.ts", 40);
    const [a2, t2] = makeToolRound("r2", "read_file", "src/b.ts", 40);
    const m3 = new AIMessage({ id: "a3", content: "已完成第一轮分析" });
    const m4 = new HumanMessage({ id: "u2", content: "现在修改 src/a.ts" });
    const [a5, t5] = makeToolRound("r3", "edit_file", "src/a.ts", 15);
    const messages = [m0, a1, t1, a2, t2, m3, m4, a5, t5];

    const cut = findCompactionCutPoint({
      messages,
      compaction: null,
      keepRecentTokens: 400,
      trigger: "auto",
    });

    expect(cut.canCompact).toBe(true);
    expect(ToolMessage.isInstance(cut.keptMessages[0])).toBe(false);
    // The last summarized message must not be an unanswered AIMessage with tool_calls
    const lastSummarized =
      cut.messagesToSummarize[cut.messagesToSummarize.length - 1];
    if (AIMessage.isInstance(lastSummarized)) {
      expect(lastSummarized.tool_calls?.length ?? 0).toBe(0);
    }
  });

  it("supports splitTurn when a single user turn has many tool rounds", () => {
    const u1 = new HumanMessage({ id: "u1", content: "重构整个模块" });
    const [a1, t1] = makeToolRound("r1", "read_file", "src/1.ts", 80);
    const [a2, t2] = makeToolRound("r2", "read_file", "src/2.ts", 80);
    const [a3, t3] = makeToolRound("r3", "edit_file", "src/3.ts", 20);
    const messages = [u1, a1, t1, a2, t2, a3, t3];

    const cut = findCompactionCutPoint({
      messages,
      compaction: null,
      keepRecentTokens: 350,
      trigger: "auto",
    });

    expect(cut.canCompact).toBe(true);
    expect(cut.isSplitTurn).toBe(true);
    expect(AIMessage.isInstance(cut.keptMessages[0])).toBe(true);
    expect(cut.firstKeptMessageId).toBe(cut.keptMessages[0].id ?? "");
  });

  it("handles chained 2nd compaction with zero gap and zero overlap", () => {
    const u1 = new HumanMessage({ id: "m1", content: "任务1".repeat(50) });
    const a1 = new AIMessage({ id: "m2", content: "回复1".repeat(50) });
    const u2 = new HumanMessage({ id: "m3", content: "任务2".repeat(50) });
    const a2 = new AIMessage({ id: "m4", content: "回复2".repeat(50) });
    const c1 = new AIMessage({
      id: "c1",
      content: "",
      additional_kwargs: { cloudforge_compaction: { compactionCount: 1 } },
    });
    const u3 = new HumanMessage({ id: "m5", content: "任务3".repeat(50) });
    const a3 = new AIMessage({ id: "m6", content: "回复3".repeat(50) });
    const u4 = new HumanMessage({ id: "m7", content: "任务4".repeat(50) });
    const a4 = new AIMessage({ id: "m8", content: "回复4".repeat(50) });

    const prevCompaction: CompactionState = {
      summary: "Summary_1",
      firstKeptMessageId: "m3",
      firstKeptMessageIndex: 2,
      rehydratedPrefix: "Prefix_1",
      tokensBefore: 1000,
      tokensAfter: 300,
      trigger: "auto",
      compactionCount: 1,
      readFiles: ["a.ts"],
      modifiedFiles: [],
      compactedAt: Date.now() - 10_000,
    };

    const messages = [u1, a1, u2, a2, c1, u3, a3, u4, a4];
    const cut = findCompactionCutPoint({
      messages,
      compaction: prevCompaction,
      keepRecentTokens: 250,
      trigger: "auto",
    });

    expect(cut.canCompact).toBe(true);
    const summarizedIds = cut.messagesToSummarize.map((m) => m.id);
    const keptIds = cut.keptMessages.map((m) => m.id);

    // m1, m2 already summarized in Summary_1 -> must NOT appear again
    expect(summarizedIds).not.toContain("m1");
    expect(summarizedIds).not.toContain("m2");
    // c1 UI marker must be skipped
    expect(summarizedIds).not.toContain("c1");
    expect(keptIds).not.toContain("c1");
    // m3 (previously kept raw) MUST now be folded into Summary_2
    expect(summarizedIds[0]).toBe("m3");
    // Combined summarized + kept covers [m3, m4, m5, m6, m7, m8] contiguously
    expect([...summarizedIds, ...keptIds]).toEqual([
      "m3",
      "m4",
      "m5",
      "m6",
      "m7",
      "m8",
    ]);
  });
});

describe("projectMessagesForLlm & estimateEffectiveContextStatus", () => {
  it("projects [rehydratedPrefix, ...keptAndNew] skipping UI compaction markers", () => {
    const m1 = new HumanMessage({ id: "m1", content: "old" });
    const m2 = new AIMessage({ id: "m2", content: "old reply" });
    const m3 = new HumanMessage({ id: "m3", content: "kept" });
    const c1 = new AIMessage({
      id: "c1",
      content: "",
      additional_kwargs: { cloudforge_compaction: { compactionCount: 1 } },
    });
    const cmd = new HumanMessage({
      id: "cmd1",
      content: "/compact",
      additional_kwargs: { cloudforge_compact_command: true },
    });
    const m4 = new HumanMessage({ id: "m4", content: "new turn" });

    const compaction: CompactionState = {
      summary: "S1",
      firstKeptMessageId: "m3",
      firstKeptMessageIndex: 2,
      rehydratedPrefix: "<compaction-summary>S1</compaction-summary>",
      tokensBefore: 100000,
      tokensAfter: 12000,
      trigger: "manual",
      compactionCount: 1,
      readFiles: [],
      modifiedFiles: [],
      compactedAt: Date.now(),
    };

    const projected = projectMessagesForLlm({
      messages: [m1, m2, m3, cmd, c1, m4],
      compaction,
    });

    expect(projected.length).toBe(3);
    expect(projected[0].content).toBe(
      "<compaction-summary>S1</compaction-summary>"
    );
    expect(projected[1].id).toBe("m3");
    expect(projected[2].id).toBe("m4");
  });

  it("ignores stale pre-compaction AIMessage usage_metadata right after compaction", () => {
    const oldHighUsageAi = new AIMessage({
      id: "m3",
      content: "done",
      usage_metadata: {
        input_tokens: 110_000,
        output_tokens: 500,
        total_tokens: 110_500,
      },
    });
    const c1 = new AIMessage({
      id: "c1",
      content: "",
      additional_kwargs: { cloudforge_compaction: { compactionCount: 1 } },
    });

    const compaction: CompactionState = {
      summary: "Compact summary",
      firstKeptMessageId: "m3",
      firstKeptMessageIndex: 0,
      rehydratedPrefix: "Compact prefix",
      tokensBefore: 110_500,
      tokensAfter: 3_000,
      trigger: "auto",
      compactionCount: 1,
      readFiles: [],
      modifiedFiles: [],
      compactedAt: Date.now(),
    };

    const status = estimateEffectiveContextStatus({
      messages: [oldHighUsageAi, c1],
      compaction,
      modelId: "deepseek-flash",
    });

    expect(status.source).toBe("estimated");
    expect(status.contextTokens).toBeLessThan(5_000);
  });

  it("keeps usage_anchored baseline across a skipped manual compaction card", () => {
    const validUsageAi = new AIMessage({
      id: "m1",
      content: "done",
      usage_metadata: {
        input_tokens: 42_000,
        output_tokens: 500,
        total_tokens: 42_500,
      },
    });
    const skippedCard = new AIMessage({
      id: "c_skip",
      content: "",
      additional_kwargs: {
        cloudforge_compaction: {
          trigger: "manual",
          skipped: true,
          compactionCount: 0,
        },
      },
    });
    const cmd = new HumanMessage({
      id: "cmd_skip",
      content: "/compact",
      additional_kwargs: { cloudforge_compact_command: true },
    });

    const status = estimateEffectiveContextStatus({
      messages: [validUsageAi, cmd, skippedCard],
      compaction: null,
      modelId: "deepseek-flash",
    });

    expect(status.source).toBe("usage_anchored");
    expect(status.contextTokens).toBe(42_500);
  });
});

describe("extractDeterministicFileLists & serialization", () => {
  it("accumulates read/modified files across compactions and deduplicates modified from read", () => {
    const [a1, t1] = makeToolRound("r1", "read_file", "src/a.ts", 2);
    const [a2, t2] = makeToolRound("r2", "edit_file", "src/a.ts", 2);
    const [a3, t3] = makeToolRound("r3", "read_file", "src/b.ts", 2);

    const res = extractDeterministicFileLists(
      [a1, t1, a2, t2, a3, t3],
      ["src/old-read.ts", "src/a.ts"],
      ["src/old-mod.ts"]
    );

    expect(res.modifiedFiles).toEqual(["src/old-mod.ts", "src/a.ts"]);
    expect(res.readFiles).toEqual(["src/old-read.ts", "src/b.ts"]);
  });

  it("clips oversized tool output and chunks serialized entries cleanly", () => {
    const hugeTool = new ToolMessage({
      tool_call_id: "c1",
      name: "read_file",
      content: "x".repeat(20_000),
    });
    const entries = serializeMessagesForCompaction([hugeTool]);
    expect(entries.length).toBe(1);
    expect(entries[0]).toContain("已预裁剪中间");
    expect(entries[0].length).toBeLessThan(5_000);

    const chunks = chunkSerializedEntries(
      ["a".repeat(8_000), "b".repeat(8_000), "c".repeat(8_000)],
      3_000
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it("builds rehydrated prefix with workspace, plan, attachments and deterministic files", () => {
    const prefix = buildRehydratedPrefix({
      summary: "## 1. 核心目标\n修复鉴权",
      trigger: "auto",
      compactionCount: 2,
      focusInstruction: "保留 JWT 签名算法",
      readFiles: ["src/read.ts"],
      modifiedFiles: ["src/auth.ts"],
      repoFullName: "acme/app",
      baseBranch: "main",
      workBranch: "codex/1234",
      workspaceTreePreview: "src/\npackage.json",
      repoContext: null,
      currentPlan: {
        title: "修复计划",
        steps: [{ title: "修改 auth.ts", status: "in_progress" }],
      },
      attachments: [
        {
          filename: "spec.pdf",
          sandboxPath: ".attachments/spec.pdf",
          category: "document",
        },
      ],
    });

    expect(prefix).toContain("acme/app");
    expect(prefix).toContain("修复计划");
    expect(prefix).toContain(".attachments/spec.pdf");
    expect(prefix).toContain("<modified-files>");
    expect(prefix).toContain("src/auth.ts");
    expect(prefix).toContain("<compaction-focus>");
  });
});
