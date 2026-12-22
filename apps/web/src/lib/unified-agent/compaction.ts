import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import {
  DEFAULT_BASE_OVERHEAD_TOKENS,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  resolveCompactionThresholds,
  resolveEffectiveContextWindow,
} from "@cloudforge/llm/context-budget";
import {
  extractMessageText,
  extractStandardMessageUsage,
} from "@cloudforge/llm/message-utils";
import type { LlmProvider } from "@cloudforge/llm/types";
import {
  type RepoContextIndex,
  formatRehydratedRepoContextMessage,
  stripRepoContextReminders,
} from "@cloudforge/repo-context";
import { z } from "zod";
import type { CompactionCardData, ContextStatusData } from "@/lib/chat/types";

export const CompactionTriggerSchema = z.enum(["manual", "auto", "overflow"]);
export type CompactionTrigger = z.infer<typeof CompactionTriggerSchema>;

/**
 * 持久化于 LangGraph `UnifiedAgentState.compaction` 的单指针压缩状态：
 * - `firstKeptMessageId`（及兜底 `firstKeptMessageIndex`）为唯一逻辑切片边界；
 * - `rehydratedPrefix` 在压缩瞬间一次性冻结，确保两次压缩之间前缀 100% 字节恒定以吃满 Prompt KV Cache。
 */
export const CompactionStateSchema = z.object({
  summary: z.string(),
  firstKeptMessageId: z.string(),
  firstKeptMessageIndex: z.number().int().min(0),
  rehydratedPrefix: z.string(),
  tokensBefore: z.number().int().min(0),
  tokensAfter: z.number().int().min(0),
  trigger: CompactionTriggerSchema,
  compactionCount: z.number().int().min(1),
  readFiles: z.array(z.string()).default(() => []),
  modifiedFiles: z.array(z.string()).default(() => []),
  compactedAt: z.number(),
  focusInstruction: z.string().optional(),
});

export type CompactionState = z.infer<typeof CompactionStateSchema>;

export interface CompactionPlanSnapshot {
  title: string;
  steps: Array<{
    title: string;
    status: "pending" | "in_progress" | "completed";
  }>;
}

export interface CompactionAttachmentManifestItem {
  filename: string;
  sandboxPath: string;
  category: string;
  metaLabel?: string;
}

const MAX_TOOL_OUTPUT_CHARS_FOR_SUMMARY = 4_000;
const TOOL_OUTPUT_HEAD_CHARS = 2_600;
const TOOL_OUTPUT_TAIL_CHARS = 1_000;
const MAX_ATTACHMENT_CHARS_FOR_SUMMARY = 2_800;
const MAX_TRACKED_FILES = 60;
const MAX_REHYDRATED_PLAN_DOC_CHARS = 8_000;
const MIN_MANUAL_COMPACT_NEW_MESSAGES = 2;
const MIN_MANUAL_COMPACT_TOKENS = 1_800;

const COMPACTION_SYSTEM_PROMPT = [
  "你是 CloudForge 的专业上下文压缩引擎。你的唯一职责是将一段较长的编程 Agent 对话与工具执行历史，提炼为高信息密度、零关键信息丢失的结构化工作摘要。",
  "请严格遵守以下要求：",
  "1. 使用与对话主要语言一致的语言（默认为简体中文）输出干净的 Markdown 摘要，不要输出任何开场白、寒暄或元说明。",
  "2. 如果输入中提供了「上一次压缩摘要」，请在其基础上做**增量合并更新**：保留仍有效的原始目标、决策与关键标识，更新进展状态，删除已被推翻或过时的细节。",
  "3. 如果输入中提供了「用户显式保留重点」，必须在摘要中优先、完整地保留该部分涉及的所有细节、字段名、路径与约束。",
  "4. 不要编造任何未出现过的文件路径、命令输出或代码结论；不确定的信息直接标注待确认。",
  "5. 必须严格按以下 5 个固定标题组织输出：",
  "   - `## 1. 核心目标与用户硬约束`（原始需求、用户澄清确认过的方案选择、明确约束或禁止项）",
  "   - `## 2. 已完成进展与关键技术决策`（已完成的功能/修改、选型理由、已经排查排除的假设或死胡同）",
  "   - `## 3. 当前状态与未解决问题`（当前报错堆栈、失败测试、尚未完成的局部改动或阻塞点）",
  "   - `## 4. 下一步明确行动`（紧接着需要执行的具体步骤）",
  "   - `## 5. 关键精确锚点`（关键文件路径、函数/类型/变量/API 名、重要命令、配置键、分支或 PR 信息）",
].join("\n");

/**
 * 判断某条持久化消息是否为仅用于前端时间线渲染的压缩相关标记消息（不进入 LLM 投影与下次摘要区间）。
 */
export function isCompactionUiMarkerMessage(msg: BaseMessage): boolean {
  const kwargs = msg.additional_kwargs as Record<string, unknown> | undefined;
  if (!kwargs) return false;
  if (kwargs.cloudforge_compaction !== undefined) return true;
  if (kwargs.cloudforge_compact_command === true) return true;
  return false;
}

/**
 * 判断某条持久化消息是否为实际生效的压缩事件落盘卡片（用于确定最近一次真实压缩发生的物理位置，以区分旧/新 usage 锚点）。
 * 跳过（`skipped: true`）的手动 `/compact` 提示卡片未改变上下文，不应重置 usage 锚点。
 */
export function isCompactionCardMessage(msg: BaseMessage): boolean {
  const kwargs = msg.additional_kwargs as Record<string, unknown> | undefined;
  const card = kwargs?.cloudforge_compaction;
  if (card === undefined || card === null) return false;
  if (
    typeof card === "object" &&
    (card as { skipped?: unknown }).skipped === true
  ) {
    return false;
  }
  return true;
}

/**
 * 解析 `firstKeptMessageId` 在当前 `state.messages` 中的索引（优先按 ID 精确查找，缺省按索引兜底）。
 */
export function resolveFirstKeptIndex(
  messages: readonly BaseMessage[],
  compaction: CompactionState | null
): number {
  if (!compaction) return 0;
  if (compaction.firstKeptMessageId) {
    const byId = messages.findIndex(
      (msg) => msg.id === compaction.firstKeptMessageId
    );
    if (byId >= 0) return byId;
  }
  return Math.min(
    Math.max(0, compaction.firstKeptMessageIndex),
    messages.length
  );
}

/**
 * 非破坏性单指针投影：
 * - `state.messages` 保持 100% Append-only，永不删除历史；
 * - 无压缩记录时过滤掉 UI 标记原样返回；
 * - 有压缩记录时返回 `[冻结的 rehydratedPrefix, ...messages.slice(firstKeptIdx) 过滤 UI 标记]`。
 */
export function projectMessagesForLlm(params: {
  messages: readonly BaseMessage[];
  compaction: CompactionState | null;
}): BaseMessage[] {
  const { messages, compaction } = params;
  if (!compaction) {
    return messages.filter((msg) => !isCompactionUiMarkerMessage(msg));
  }

  const startIdx = resolveFirstKeptIndex(messages, compaction);
  const keptAndNew = messages
    .slice(startIdx)
    .filter((msg) => !isCompactionUiMarkerMessage(msg));

  const prefixMessage = new HumanMessage({
    content: compaction.rehydratedPrefix,
    additional_kwargs: {
      cloudforge_internal: true,
      cloudforge_compacted_prefix: true,
    },
  });

  return [prefixMessage, ...keptAndNew];
}

/**
 * 双轨精确计算当前会话的有效上下文占用：
 * 1. 仅信任**最后一次压缩卡片之后**产生的 `AIMessage` 上的真实服务端 `usage_metadata`（防止误读压缩前保留尾部的旧高水位 usage 导致死循环）；
 * 2. 将该 `AIMessage` 之后新追加的消息用本地确定性估算器累加；
 * 3. 若上次压缩后尚无新 `AIMessage`（或首轮调用前），直接按固定系统开销 + 投影消息本地估算。
 */
export function estimateEffectiveContextStatus(params: {
  messages: readonly BaseMessage[];
  compaction: CompactionState | null;
  modelId?: string;
  baseOverheadTokens?: number;
  env?: Record<string, string | undefined>;
}): ContextStatusData {
  const {
    messages,
    compaction,
    modelId,
    baseOverheadTokens = DEFAULT_BASE_OVERHEAD_TOKENS,
    env,
  } = params;

  const contextWindow = resolveEffectiveContextWindow(modelId, env);
  const compactionCount = compaction?.compactionCount ?? 0;
  const lastCompactedAt = compaction?.compactedAt;

  // 找到最后一条压缩卡片标记的物理位置，压缩前保留的旧 AIMessage 的 usage 不可作为当前窗口基线
  let lastCompactionMarkerIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isCompactionCardMessage(messages[i])) {
      lastCompactionMarkerIdx = i;
      break;
    }
  }

  const startSearchIdx = Math.max(
    lastCompactionMarkerIdx + 1,
    resolveFirstKeptIndex(messages, compaction)
  );

  let anchorIdx = -1;
  let anchorTokens = 0;
  for (let i = messages.length - 1; i >= startSearchIdx; i -= 1) {
    const msg = messages[i];
    if (!AIMessage.isInstance(msg) || isCompactionUiMarkerMessage(msg)) {
      continue;
    }
    const usage = extractStandardMessageUsage(msg);
    if (usage && usage.inputTokens > 0) {
      anchorIdx = i;
      anchorTokens = usage.inputTokens + usage.outputTokens;
      break;
    }
  }

  if (anchorIdx >= 0) {
    const trailingMessages = messages
      .slice(anchorIdx + 1)
      .filter((msg) => !isCompactionUiMarkerMessage(msg));
    const trailingEstimate = estimateMessagesTokens(trailingMessages);
    const contextTokens = Math.max(0, anchorTokens + trailingEstimate);
    return {
      contextTokens,
      contextWindow,
      usageRatio:
        contextWindow > 0
          ? Math.round((contextTokens / contextWindow) * 10_000) / 10_000
          : 0,
      compactionCount,
      ...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
      source: "usage_anchored",
    };
  }

  const projected = projectMessagesForLlm({ messages, compaction });
  const hasVisibleContent = projected.length > 0;
  const contextTokens = hasVisibleContent
    ? baseOverheadTokens + estimateMessagesTokens(projected)
    : 0;

  return {
    contextTokens,
    contextWindow,
    usageRatio:
      contextWindow > 0
        ? Math.round((contextTokens / contextWindow) * 10_000) / 10_000
        : 0,
    compactionCount,
    ...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
    source: "estimated",
  };
}

/**
 * 判断当前是否达到自动压缩高水位阈值（仅在有可压缩历史时返回 true）。
 */
export function shouldTriggerAutoCompaction(params: {
  messages: readonly BaseMessage[];
  compaction: CompactionState | null;
  modelId?: string;
  env?: Record<string, string | undefined>;
}): { shouldCompact: boolean; status: ContextStatusData; triggerTokens: number } {
  const status = estimateEffectiveContextStatus(params);
  const thresholds = resolveCompactionThresholds(
    status.contextWindow,
    params.env
  );

  if (status.contextTokens < thresholds.triggerTokens) {
    return {
      shouldCompact: false,
      status,
      triggerTokens: thresholds.triggerTokens,
    };
  }

  const plan = findCompactionCutPoint({
    messages: params.messages,
    compaction: params.compaction,
    keepRecentTokens: thresholds.autoKeepRecentTokens,
    trigger: "auto",
  });

  return {
    shouldCompact: plan.canCompact,
    status,
    triggerTokens: thresholds.triggerTokens,
  };
}

export interface CompactionCutResult {
  canCompact: boolean;
  skipReason?: string;
  /** 本次增量需要送去摘要的消息列表（已过滤 UI 标记，严格对应 [prevFirstKept, nextFirstKept)） */
  messagesToSummarize: BaseMessage[];
  /** 原样保留的近期消息列表（已过滤 UI 标记） */
  keptMessages: BaseMessage[];
  /** 新边界指针在 `state.messages` 中的物理索引 */
  firstKeptMessageIndex: number;
  /** 新边界指针消息的 ID（可能为空字符串，此时由索引兜底） */
  firstKeptMessageId: string;
  /** 是否发生超大单轮切分（切分点落在回合内部的 AIMessage 边界） */
  isSplitTurn: boolean;
}

interface ActiveMessageEntry {
  msg: BaseMessage;
  originalIndex: number;
  tokens: number;
}

function isInternalHumanMessage(msg: BaseMessage): boolean {
  if (!HumanMessage.isInstance(msg)) return false;
  const kwargs = msg.additional_kwargs as Record<string, unknown> | undefined;
  if (kwargs?.cloudforge_internal === true) return true;
  const text = extractMessageText(msg.content).trim();
  return text.startsWith("[云端沙箱已就绪]") || text.startsWith("[系统提示]");
}

function isValidCutBoundary(
  active: readonly ActiveMessageEntry[],
  idx: number
): boolean {
  if (idx <= 0 || idx >= active.length) return false;
  const cur = active[idx].msg;
  const prev = active[idx - 1].msg;

  // 绝不能落在 ToolMessage 上，否则会与发起它的 AIMessage(tool_calls) 割裂
  if (ToolMessage.isInstance(cur)) return false;

  // 绝不能切在未闭合的 AIMessage(tool_calls) 与其工具结果之间
  if (
    AIMessage.isInstance(prev) &&
    Array.isArray(prev.tool_calls) &&
    prev.tool_calls.length > 0
  ) {
    return false;
  }

  // 内部辅助 HumanMessage（如附件上下文、模式提醒）应紧跟所属用户回合，不作为独立切分起点
  if (isInternalHumanMessage(cur)) return false;

  return HumanMessage.isInstance(cur) || AIMessage.isInstance(cur);
}

/**
 * 倒推查找合法的上下文切分点：
 * - 仅扫描 `[prevFirstKeptIdx .. end]` 中的活跃非标记消息；
 * - 优先保留尾部 `keepRecentTokens` 原文；
 * - 严格保持 `AIMessage(tool_calls)` 与 `ToolMessage` 组完整配对；
 * - 支持单轮超长 `splitTurn`（切在回合内部的合法 `AIMessage` 边界）。
 */
export function findCompactionCutPoint(params: {
  messages: readonly BaseMessage[];
  compaction: CompactionState | null;
  keepRecentTokens: number;
  trigger: CompactionTrigger;
}): CompactionCutResult {
  const { messages, compaction, keepRecentTokens, trigger } = params;
  const prevStartIdx = resolveFirstKeptIndex(messages, compaction);

  const active: ActiveMessageEntry[] = [];
  for (let i = prevStartIdx; i < messages.length; i += 1) {
    const msg = messages[i];
    if (isCompactionUiMarkerMessage(msg)) continue;
    active.push({
      msg,
      originalIndex: i,
      tokens: estimateMessageTokens(msg),
    });
  }

  if (active.length < 2) {
    return {
      canCompact: false,
      skipReason: compaction
        ? "距离上次压缩新增对话很少，暂无需再次压缩。"
        : "当前会话消息较少，暂无需压缩。",
      messagesToSummarize: [],
      keptMessages: active.map((a) => a.msg),
      firstKeptMessageIndex: prevStartIdx,
      firstKeptMessageId: messages[prevStartIdx]?.id ?? "",
      isSplitTurn: false,
    };
  }

  const validBoundaries: number[] = [];
  for (let i = 1; i < active.length; i += 1) {
    if (isValidCutBoundary(active, i)) {
      validBoundaries.push(i);
    }
  }

  if (validBoundaries.length === 0) {
    return {
      canCompact: false,
      skipReason: "当前处于单个尚未切分的对话轮次内，暂无可压缩的历史消息。",
      messagesToSummarize: [],
      keptMessages: active.map((a) => a.msg),
      firstKeptMessageIndex: prevStartIdx,
      firstKeptMessageId: messages[prevStartIdx]?.id ?? "",
      isSplitTurn: false,
    };
  }

  // 从末尾倒推累加 Token，寻找最靠前且使尾部 <= keepRecentTokens 的合法切分点
  const suffixTokens = new Array<number>(active.length + 1).fill(0);
  for (let i = active.length - 1; i >= 0; i -= 1) {
    suffixTokens[i] = suffixTokens[i + 1] + active[i].tokens;
  }

  let chosenActiveIdx = -1;
  for (const boundaryIdx of validBoundaries) {
    if (suffixTokens[boundaryIdx] <= keepRecentTokens) {
      chosenActiveIdx = boundaryIdx;
      break;
    }
  }

  // 若连最后一段合法尾部本身都超过了 keepRecentTokens（例如单条工具输出极长），
  // 选取最靠后的合法切分点以保证每次压缩都能推进边界、绝不卡死
  if (chosenActiveIdx < 0) {
    chosenActiveIdx = validBoundaries[validBoundaries.length - 1];
  }

  const messagesToSummarize = active
    .slice(0, chosenActiveIdx)
    .map((entry) => entry.msg);
  const keptMessages = active
    .slice(chosenActiveIdx)
    .map((entry) => entry.msg);

  const summarizeTokens = messagesToSummarize.reduce(
    (sum, msg) => sum + estimateMessageTokens(msg),
    0
  );

  // 手动 /compact 过短保护：避免刚发一两句或刚压缩完立刻空跑摘要
  if (
    trigger === "manual" &&
    messagesToSummarize.length < MIN_MANUAL_COMPACT_NEW_MESSAGES &&
    summarizeTokens < MIN_MANUAL_COMPACT_TOKENS
  ) {
    return {
      canCompact: false,
      skipReason: compaction
        ? "距离上次压缩新增上下文较少，暂无需再次压缩。"
        : "当前上下文占用较低，暂无需压缩。",
      messagesToSummarize: [],
      keptMessages: active.map((a) => a.msg),
      firstKeptMessageIndex: prevStartIdx,
      firstKeptMessageId: messages[prevStartIdx]?.id ?? "",
      isSplitTurn: false,
    };
  }

  const cutEntry = active[chosenActiveIdx];
  const isSplitTurn = AIMessage.isInstance(cutEntry.msg);

  return {
    canCompact: true,
    messagesToSummarize,
    keptMessages,
    firstKeptMessageIndex: cutEntry.originalIndex,
    firstKeptMessageId: cutEntry.msg.id ?? "",
    isSplitTurn,
  };
}

/**
 * 确定性文件追踪（借鉴 Pi Agent）：
 * 直接从被压缩区间内的 `read_file` / `edit_file` / `write_file` 工具调用中提取路径，
 * 与历史列表合并去重，不依赖 LLM 记忆。
 */
export function extractDeterministicFileLists(
  messages: readonly BaseMessage[],
  prevReadFiles: readonly string[] = [],
  prevModifiedFiles: readonly string[] = []
): { readFiles: string[]; modifiedFiles: string[] } {
  const modifiedSet = new Set<string>();
  const readSet = new Set<string>();

  for (const p of prevModifiedFiles) {
    const trimmed = p.trim();
    if (trimmed) modifiedSet.add(trimmed);
  }
  for (const p of prevReadFiles) {
    const trimmed = p.trim();
    if (trimmed) readSet.add(trimmed);
  }

  for (const msg of messages) {
    if (!AIMessage.isInstance(msg)) continue;
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    for (const call of calls) {
      const args = (call.args ?? {}) as Record<string, unknown>;
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) continue;

      if (call.name === "edit_file" || call.name === "write_file") {
        // 重新插入以维持最近修改靠后的顺序
        modifiedSet.delete(rawPath);
        modifiedSet.add(rawPath);
      } else if (call.name === "read_file") {
        readSet.delete(rawPath);
        readSet.add(rawPath);
      }
    }
  }

  for (const modPath of modifiedSet) {
    readSet.delete(modPath);
  }

  const capTail = (set: Set<string>): string[] => {
    const arr = Array.from(set);
    return arr.length > MAX_TRACKED_FILES
      ? arr.slice(arr.length - MAX_TRACKED_FILES)
      : arr;
  };

  return {
    readFiles: capTail(readSet),
    modifiedFiles: capTail(modifiedSet),
  };
}

function clipTextHeadTail(
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number
): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - headChars - tailChars;
  return [
    text.slice(0, headChars),
    `\n... [已预裁剪中间 ${omitted} 字符以防摘要溢出] ...\n`,
    text.slice(text.length - tailChars),
  ].join("");
}

/**
 * 将待压缩消息序列化为紧凑、对大工具输出做过预裁剪的纯文本条目列表，供摘要模型消费。
 */
export function serializeMessagesForCompaction(
  messages: readonly BaseMessage[]
): string[] {
  const entries: string[] = [];

  for (const msg of messages) {
    if (isCompactionUiMarkerMessage(msg)) continue;

    if (HumanMessage.isInstance(msg)) {
      const kwargs = msg.additional_kwargs as Record<string, unknown> | undefined;
      if (kwargs?.cloudforge_repo_context === true) {
        // 仓库规范将在压缩后由代码确定性重注水，无需让摘要模型重复复述
        continue;
      }
      const rawText = extractMessageText(msg.content).trim();
      if (!rawText) continue;
      if (rawText.startsWith("[云端沙箱已就绪]")) {
        // 工作区概览同样由代码确定性重注水
        continue;
      }
      if (kwargs?.cloudforge_attachment_context === true) {
        const clipped = clipTextHeadTail(
          rawText,
          MAX_ATTACHMENT_CHARS_FOR_SUMMARY,
          1_800,
          600
        );
        entries.push(`[用户附件上下文]\n${clipped}`);
        continue;
      }
      if (kwargs?.cloudforge_internal === true) {
        entries.push(`[系统事件]\n${rawText.slice(0, 800)}`);
        continue;
      }
      entries.push(`[用户]\n${clipTextHeadTail(rawText, 6_000, 4_000, 1_500)}`);
      continue;
    }

    if (AIMessage.isInstance(msg)) {
      const parts: string[] = [];
      const text = extractMessageText(msg.content).trim();
      if (text) {
        parts.push(clipTextHeadTail(text, 6_000, 4_000, 1_500));
      }
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (calls.length > 0) {
        const callSummaries = calls.map((call) => {
          let argStr = "";
          try {
            argStr = JSON.stringify(call.args ?? {});
          } catch {
            argStr = "{}";
          }
          if (argStr.length > 600) {
            argStr = `${argStr.slice(0, 500)}...(truncated)`;
          }
          return `- ${call.name}(${argStr})`;
        });
        parts.push(`工具调用:\n${callSummaries.join("\n")}`);
      }
      if (parts.length > 0) {
        entries.push(`[助手]\n${parts.join("\n")}`);
      }
      continue;
    }

    if (ToolMessage.isInstance(msg)) {
      const rawText = stripRepoContextReminders(
        extractMessageText(msg.content)
      ).trim();
      if (!rawText) continue;
      const toolName = msg.name || "tool";
      const clipped = clipTextHeadTail(
        rawText,
        MAX_TOOL_OUTPUT_CHARS_FOR_SUMMARY,
        TOOL_OUTPUT_HEAD_CHARS,
        TOOL_OUTPUT_TAIL_CHARS
      );
      entries.push(`[工具结果: ${toolName}]\n${clipped}`);
    }
  }

  return entries;
}

/**
 * 将序列化后的条目按单次安全 Token 预算切分为 1~N 块，用于滚动归约防止摘要调用自身溢出。
 */
export function chunkSerializedEntries(
  entries: readonly string[],
  maxTokensPerChunk: number
): string[] {
  if (entries.length === 0) return [];
  const safeBudget = Math.max(2_048, maxTokensPerChunk);

  const chunks: string[] = [];
  let currentParts: string[] = [];
  let currentTokens = 0;

  for (const entry of entries) {
    const entryTokens = estimateTextTokens(entry) + 8;
    if (currentParts.length > 0 && currentTokens + entryTokens > safeBudget) {
      chunks.push(currentParts.join("\n\n---\n\n"));
      currentParts = [];
      currentTokens = 0;
    }
    currentParts.push(entry);
    currentTokens += entryTokens;
  }

  if (currentParts.length > 0) {
    chunks.push(currentParts.join("\n\n---\n\n"));
  }

  return chunks;
}

function buildSummarizerUserPrompt(params: {
  prevSummary?: string;
  transcriptChunk: string;
  focusInstruction?: string;
  isSplitTurn: boolean;
  chunkIndex: number;
  totalChunks: number;
  readFiles: readonly string[];
  modifiedFiles: readonly string[];
}): string {
  const sections: string[] = [];

  if (params.prevSummary?.trim()) {
    sections.push(
      `## 上一次压缩摘要（请在此基础上做增量合并更新）\n${params.prevSummary.trim()}`
    );
  }

  if (params.focusInstruction?.trim()) {
    sections.push(
      `## 用户显式保留重点（最高优先级，必须完整保留）\n${params.focusInstruction.trim()}`
    );
  }

  if (params.modifiedFiles.length > 0 || params.readFiles.length > 0) {
    const fileLines: string[] = [];
    if (params.modifiedFiles.length > 0) {
      fileLines.push(`- 已修改文件：${params.modifiedFiles.join(", ")}`);
    }
    if (params.readFiles.length > 0) {
      fileLines.push(`- 已读取文件：${params.readFiles.slice(-20).join(", ")}`);
    }
    sections.push(`## 确定性文件操作记录（仅供参考）\n${fileLines.join("\n")}`);
  }

  const chunkHint =
    params.totalChunks > 1
      ? `（分块归约进度：第 ${params.chunkIndex + 1}/${params.totalChunks} 块）`
      : "";
  const splitTurnHint = params.isSplitTurn
    ? "\n注意：本次压缩发生在超长单轮工具循环中途，请特别总结清楚当前回合前半段已完成的操作、发现的问题与中间结论，以便无缝衔接保留的尾部消息。"
    : "";

  sections.push(
    `## 本次新增待压缩的对话与工具执行记录 ${chunkHint}${splitTurnHint}\n\n${params.transcriptChunk}`
  );

  sections.push(
    "请严格按照系统提示词要求的 5 个固定 Markdown 标题输出合并后的最新工作摘要："
  );

  return sections.join("\n\n");
}

/**
 * 执行迭代链式结构化摘要（支持超长历史自动滚动分块归约，防止摘要调用自身溢出）。
 */
export async function generateCompactionSummary(params: {
  provider: LlmProvider;
  modelId: string;
  messagesToSummarize: readonly BaseMessage[];
  prevSummary?: string;
  focusInstruction?: string;
  isSplitTurn: boolean;
  readFiles: readonly string[];
  modifiedFiles: readonly string[];
  summarizerInputBudgetTokens: number;
  cacheKey?: string;
  config?: LangGraphRunnableConfig;
}): Promise<string> {
  const serialized = serializeMessagesForCompaction(params.messagesToSummarize);
  if (serialized.length === 0) {
    return (
      params.prevSummary?.trim() ||
      "## 1. 核心目标与用户硬约束\n沿用当前会话既有目标与工作区状态。"
    );
  }

  const prevSummaryOverhead = params.prevSummary
    ? estimateTextTokens(params.prevSummary) + 600
    : 600;
  const chunkBudget = Math.max(
    2_500,
    params.summarizerInputBudgetTokens - prevSummaryOverhead
  );
  const chunks = chunkSerializedEntries(serialized, chunkBudget);

  let rollingSummary = params.prevSummary?.trim() || "";

  for (let i = 0; i < chunks.length; i += 1) {
    const prompt = buildSummarizerUserPrompt({
      prevSummary: rollingSummary || undefined,
      transcriptChunk: chunks[i],
      focusInstruction: params.focusInstruction,
      isSplitTurn: params.isSplitTurn && i === chunks.length - 1,
      chunkIndex: i,
      totalChunks: chunks.length,
      readFiles: params.readFiles,
      modifiedFiles: params.modifiedFiles,
    });

    const response = await params.provider.invoke({
      model: params.modelId,
      systemPrompt: COMPACTION_SYSTEM_PROMPT,
      messages: [new HumanMessage(prompt)],
      temperature: 0.1,
      cacheKey: params.cacheKey,
      config: params.config,
    });

    const nextText = extractMessageText(response.content).trim();
    if (nextText) {
      rollingSummary = nextText;
    }
  }

  return (
    rollingSummary ||
    "## 1. 核心目标与用户硬约束\n历史上下文已压缩，请结合保留的近期消息与确定性文件清单继续推进。"
  );
}

/**
 * 一次性生成并冻结压缩后的重注水前缀（Claude Code Rehydration + Pi 确定性元数据）：
 * 涵盖工作区锚点、根级规范/Skills、活跃计划、已确认 implement.md、附件清单与结构化压缩摘要。
 */
export function buildRehydratedPrefix(params: {
  summary: string;
  trigger: CompactionTrigger;
  compactionCount: number;
  focusInstruction?: string;
  readFiles: readonly string[];
  modifiedFiles: readonly string[];
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  workspaceTreePreview?: string;
  repoContext: RepoContextIndex | null;
  repoContextDigest?: string;
  loadedSkillNames?: readonly string[];
  currentPlan?: CompactionPlanSnapshot | null;
  planDoc?: string;
  attachments?: readonly CompactionAttachmentManifestItem[];
}): string {
  const blocks: string[] = [];

  // 1. 工作区基础锚点
  if (params.repoFullName) {
    const wsLines = [
      `[云端沙箱工作区锚点] 仓库：${params.repoFullName}（基准分支：${params.baseBranch || "main"}，当前工作分支：${params.workBranch || "main"}）`,
    ];
    if (params.workspaceTreePreview?.trim()) {
      wsLines.push(`顶层文件概览：\n${params.workspaceTreePreview.trim()}`);
    }
    blocks.push(wsLines.join("\n\n"));
  }

  // 2. 仓库规范与 Skills 目录重注水
  const repoReminder = formatRehydratedRepoContextMessage({
    index: params.repoContext,
    rootDigest: params.repoContextDigest,
    loadedSkills: params.loadedSkillNames,
  });
  if (repoReminder) {
    blocks.push(repoReminder);
  }

  // 3. 活跃任务执行计划（update_plan）
  if (params.currentPlan && params.currentPlan.steps.length > 0) {
    const completed = params.currentPlan.steps.filter(
      (s) => s.status === "completed"
    ).length;
    const planLines = [
      `## 当前活跃执行计划（已完成 ${completed}/${params.currentPlan.steps.length} 步）：${params.currentPlan.title}`,
      ...params.currentPlan.steps.map(
        (step, idx) => `${idx + 1}. [${step.status}] ${step.title}`
      ),
    ];
    blocks.push(planLines.join("\n"));
  }

  // 4. 已批准/生成的 implement.md 规划文档锚点
  if (params.planDoc?.trim()) {
    const trimmedDoc = params.planDoc.trim();
    const cappedDoc =
      trimmedDoc.length > MAX_REHYDRATED_PLAN_DOC_CHARS
        ? `${trimmedDoc.slice(0, MAX_REHYDRATED_PLAN_DOC_CHARS)}\n\n...（implement.md 较长，以上为前 ${MAX_REHYDRATED_PLAN_DOC_CHARS} 字符核心方案）`
        : trimmedDoc;
    blocks.push(`## 当前会话 implement.md 规划文档\n${cappedDoc}`);
  }

  // 5. 会话附件清单（保障 Agent 知道仍可通过 read_file 访问 .attachments/）
  if (params.attachments && params.attachments.length > 0) {
    const attLines = params.attachments.map(
      (att) =>
        `- \`${att.sandboxPath}\` (${att.filename} · ${att.category}${att.metaLabel ? ` · ${att.metaLabel}` : ""})`
    );
    blocks.push(
      [
        "## 当前会话已上传附件清单（仍位于沙箱只读目录，可按需用 `read_file` / `search_code` 查阅）",
        ...attLines,
      ].join("\n")
    );
  }

  // 6. 结构化上下文压缩摘要 + 代码确定性文件清单
  const summaryBodyParts: string[] = [params.summary.trim()];

  if (params.focusInstruction?.trim()) {
    summaryBodyParts.push(
      `<compaction-focus>\n${params.focusInstruction.trim()}\n</compaction-focus>`
    );
  }

  if (params.modifiedFiles.length > 0) {
    summaryBodyParts.push(
      `<modified-files>\n${params.modifiedFiles.map((f) => `- ${f}`).join("\n")}\n</modified-files>`
    );
  }

  if (params.readFiles.length > 0) {
    summaryBodyParts.push(
      `<read-files>\n${params.readFiles.map((f) => `- ${f}`).join("\n")}\n</read-files>`
    );
  }

  blocks.push(
    [
      `<compaction-summary count="${params.compactionCount}" trigger="${params.trigger}">`,
      "以下为此前已压缩的历史对话工作摘要；紧随本消息之后的是原样保留的近期对话与工具执行记录。请直接衔接上下文继续推进，无需向用户重复说明摘要本身。",
      "",
      summaryBodyParts.join("\n\n"),
      "</compaction-summary>",
    ].join("\n")
  );

  return blocks.join("\n\n---\n\n");
}

/**
 * 构造用于前端渲染与 Checkpoint 持久化的压缩卡片数据。
 */
export function buildCompactionCardData(params: {
  trigger: CompactionTrigger;
  skipped?: boolean;
  skipReason?: string;
  tokensBefore: number;
  tokensAfter: number;
  contextWindow: number;
  compactedMessageCount: number;
  keptMessageCount: number;
  summary: string;
  focusInstruction?: string;
  readFiles: readonly string[];
  modifiedFiles: readonly string[];
  compactionCount: number;
  compactedAt: number;
}): CompactionCardData {
  return {
    trigger: params.trigger,
    ...(params.skipped ? { skipped: true } : {}),
    ...(params.skipReason ? { skipReason: params.skipReason } : {}),
    tokensBefore: Math.max(0, Math.floor(params.tokensBefore)),
    tokensAfter: Math.max(0, Math.floor(params.tokensAfter)),
    contextWindow: Math.max(1, Math.floor(params.contextWindow)),
    compactedMessageCount: Math.max(0, Math.floor(params.compactedMessageCount)),
    keptMessageCount: Math.max(0, Math.floor(params.keptMessageCount)),
    summary: params.summary,
    ...(params.focusInstruction?.trim()
      ? { focusInstruction: params.focusInstruction.trim() }
      : {}),
    readFiles: [...params.readFiles],
    modifiedFiles: [...params.modifiedFiles],
    compactionCount: Math.max(0, Math.floor(params.compactionCount)),
    compactedAt: params.compactedAt,
  };
}
