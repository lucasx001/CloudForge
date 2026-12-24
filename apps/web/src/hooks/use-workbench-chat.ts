"use client";

import { Chat, useChat } from "@ai-sdk/react";
import type { RepoContextSummary } from "@cloudforge/repo-context";
import { useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cancelAgentRunAction } from "@/actions/agent";
import { deleteSessionAction, reopenClosedPrAction } from "@/actions/sessions";
import { preloadTimelineRow } from "@/components/workbench/conversation-timeline";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import type {
  CloudForgeUIMessage,
  ContextStatusData,
  SubagentCardData,
} from "@/lib/chat/types";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { SessionDetailSnapshot } from "@/lib/server/session-cache";
import type {
  AgentInterruptPayload,
  ClarificationAnswerItem,
} from "@/lib/unified-agent/graph";
import { parseSlashCommand } from "@/lib/workbench/commands";
import {
  conversationQueryKey,
  fetchConversationDetail,
} from "@/lib/workbench/conversation-query";
import { TriggerChatTransport } from "@/lib/workbench/trigger-chat-transport";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

export type PublishResumeAction = "approve_pr" | "revise" | "finish";
export type PlanReviewResumeAction =
  | "approve_plan"
  | "revise_plan"
  | "cancel_plan";

function extractSubagentCardsFromMessages(
  messages: CloudForgeUIMessage[]
): SubagentCardData[] {
  const cards: SubagentCardData[] = [];
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      if (part.type === "data-subagent") {
        cards.push(part.data);
      }
    }
  }
  return cards;
}

interface SessionStreamEvent {
  type: "created" | "status" | "ready" | "error";
  session?: SessionItem;
  phase?: "creating_sandbox" | "cloning";
  sandboxId?: string;
  message?: string;
  sandboxMeta?: SandboxMeta;
  error?: string;
}

interface ChatPoolEntry {
  threadId: string;
  chat: Chat<CloudForgeUIMessage>;
  unsubscribeMessages: () => void;
  lastTouchedAt: number;
}

const MAX_IDLE_CHAT_INSTANCES = 12;
// 非 busy 且超过该时长未被访问的池实例将被兜底回收（避免长期使用后 busy 实例永不回收导致池无限增长）
const IDLE_CHAT_TTL_MS = 10 * 60 * 1000;
const STREAM_CACHE_SYNC_THROTTLE_MS = 300;
const PREFETCH_STALE_TIME_MS = 30_000;

function formatClarificationUserDisplay(
  interrupt: Extract<AgentInterruptPayload, { kind: "clarification" }>,
  answers: ClarificationAnswerItem[],
  note?: string
): string {
  const answerMap = new Map(answers.map((a) => [a.questionId, a]));
  const lines: string[] = [];

  for (let i = 0; i < interrupt.questions.length; i += 1) {
    const q = interrupt.questions[i];
    const ans = answerMap.get(q.id);
    if (!ans || (ans.selectedKeys.length === 0 && !ans.customText?.trim())) {
      lines.push(`${i + 1}. ${q.question} → 由 Agent 按推荐方案决定`);
      continue;
    }

    const parts: string[] = [];
    if (ans.selectedKeys.length > 0) {
      const labels = ans.selectedKeys.map((k) => {
        const found = q.options.find(
          (o) => o.key.toUpperCase() === k.toUpperCase()
        );
        return found ? `${found.key}. ${found.label}` : k;
      });
      parts.push(labels.join("、"));
    }
    if (ans.customText?.trim()) {
      parts.push(ans.customText.trim());
    }
    lines.push(
      `${i + 1}. ${q.question} → ${parts.join("（补充：")}${ans.selectedKeys.length > 0 && ans.customText?.trim() ? "）" : ""}`
    );
  }

  if (note?.trim()) {
    lines.push(`补充说明：${note.trim()}`);
  }

  return lines.join("\n");
}

type CloudForgeMessagePart = CloudForgeUIMessage["parts"][number];

/** 值浅比较：对象逐 key、数组逐项（含长度）；超过深度上限时保守判为「不同」（宁可多覆盖一次） */
function isSameShallowValue(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (depth <= 0) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isSameShallowValue(a[i], b[i], depth - 1)) return false;
    }
    return true;
  }
  if (
    typeof a === "object" &&
    a !== null &&
    typeof b === "object" &&
    b !== null
  ) {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const keys = new Set<string>([
      ...Object.keys(aRecord),
      ...Object.keys(bRecord),
    ]);
    for (const key of keys) {
      if (!isSameShallowValue(aRecord[key], bRecord[key], depth - 1)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isSameMessagePart(
  a: CloudForgeMessagePart,
  b: CloudForgeMessagePart
): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;

  if (a.type === "text" && b.type === "text") {
    return a.text === b.text && a.state === b.state;
  }
  if (a.type === "reasoning" && b.type === "reasoning") {
    return a.text === b.text && a.state === b.state;
  }
  if (a.type === "dynamic-tool" && b.type === "dynamic-tool") {
    return (
      a.toolCallId === b.toolCallId &&
      a.state === b.state &&
      a.toolName === b.toolName
    );
  }
  if (a.type === "data-plan" && b.type === "data-plan") {
    if (a.id !== b.id || a.data.title !== b.data.title) return false;
    const stepsA = a.data.steps ?? [];
    const stepsB = b.data.steps ?? [];
    if (stepsA.length !== stepsB.length) return false;
    for (let i = 0; i < stepsA.length; i += 1) {
      if (
        stepsA[i].title !== stepsB[i].title ||
        stepsA[i].status !== stepsB[i].status
      ) {
        return false;
      }
    }
    return true;
  }
  if (a.type === "data-subagent" && b.type === "data-subagent") {
    return (
      a.data.subagentId === b.data.subagentId &&
      a.data.status === b.data.status &&
      a.data.stepCount === b.data.stepCount &&
      a.data.toolCallCount === b.data.toolCallCount &&
      a.data.summary === b.data.summary &&
      a.data.errorText === b.data.errorText
    );
  }
  if (a.type === "data-plan-doc" && b.type === "data-plan-doc") {
    return (
      a.id === b.id &&
      a.data.title === b.data.title &&
      a.data.content === b.data.content
    );
  }
  if (a.type === "data-clarification" && b.type === "data-clarification") {
    return a.id === b.id && a.data.responseSummary === b.data.responseSummary;
  }
  if (a.type === "data-pr" && b.type === "data-pr") {
    return (
      a.data.prNumber === b.data.prNumber &&
      a.data.prUrl === b.data.prUrl &&
      a.data.updated === b.data.updated
    );
  }
  if (a.type === "data-status" && b.type === "data-status") {
    return a.data.phase === b.data.phase && a.data.message === b.data.message;
  }
  if (a.type === "data-compaction" && b.type === "data-compaction") {
    return (
      a.id === b.id &&
      a.data.compactedAt === b.data.compactedAt &&
      a.data.tokensAfter === b.data.tokensAfter
    );
  }
  // 未逐一列举的 part（data-diff / data-sandbox / data-meta / custom 等）：
  // 退回逐 key 浅比较，避免内容变化被误判为「相同」而短路水合。
  return isSameShallowValue(a, b, 4);
}

function isSameMessageList(
  a: CloudForgeUIMessage[],
  b: CloudForgeUIMessage[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const messageA = a[i];
    const messageB = b[i];
    if (messageA === messageB) continue;
    if (messageA.id !== messageB.id || messageA.role !== messageB.role) {
      return false;
    }
    const partsA = messageA.parts ?? [];
    const partsB = messageB.parts ?? [];
    if (partsA.length !== partsB.length) return false;
    for (let j = 0; j < partsA.length; j += 1) {
      if (!isSameMessagePart(partsA[j], partsB[j])) return false;
    }
  }
  return true;
}

function isChatBusy(chat: Chat<CloudForgeUIMessage> | undefined): boolean {
  if (!chat) return false;
  return chat.status === "submitted" || chat.status === "streaming";
}

/**
 * 多会话并发 `Chat` 实例池 + 实时 TanStack Query 缓存同步：
 * - 每个 `threadId` 拥有独立的 `@ai-sdk/react` `Chat` 实例，切走会话时 **不再 `stop()` 断流**；
 * - 后台运行中的会话持续消费 Trigger.dev Realtime Stream，并按 300ms 节流及关键事件（diff/interrupt/pr/finish）实时写入 `QueryCache`；
 * - 切回运行中或刚在后台跑完的会话时，UI 直接绑定对应活 `Chat` 实例，0ms 展示最新逐字进度，无需重连与从头重放。
 */
export function useWorkbenchChat() {
  const router = useRouter();
  const params = useParams<{ threadId?: string }>();
  const queryClient = useQueryClient();
  const storeApi = useWorkbenchStoreApi();

  const routeThreadId =
    typeof params?.threadId === "string" && params.threadId
      ? decodeURIComponent(params.threadId)
      : null;

  // 新建会话在等待 DB `created` 落库并完成 router.push 跳转之前的临时绑定 ID
  const [creatingThreadId, setCreatingThreadId] = useState<string | null>(null);
  const pendingCreateNavigationRef = useRef<string | null>(null);
  // 响应式记录正在初始化沙箱的会话集合，确保初始化结束后 ConversationRouteView 可靠重新同步
  const [initializingThreadIds, setInitializingThreadIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  // 按 threadId 管理独立的 AI SDK Chat 实例池（仅在删除/登出/超上限空闲回收时销毁）
  const chatPoolRef = useRef<Map<string, ChatPoolEntry>>(new Map());
  // 记录曾发生过异常中断/后台未同步完的会话，供后台 refetch 决定是否绕过服务端短缓存
  const dirtyThreadsRef = useRef<Set<string>>(new Set());
  // 记录尾部流可能未收到终态 chunk 的会话，防止 onFinish 误清 dirty 标记导致错过 data-interrupt
  const truncatedStreamThreadsRef = useRef<Set<string>>(new Set());
  // 记录由本 Hook 主动写入 QueryCache 的快照引用，避免当前活跃会话回环重复水合
  const lastWrittenSnapshotsRef = useRef<Map<string, SessionDetailSnapshot>>(
    new Map()
  );
  // 记录最近已水合到 Zustand 的快照引用，避免 isFetching 状态切换导致同一份快照重复触发水合
  const lastHydratedSnapshotsRef = useRef<Map<string, SessionDetailSnapshot>>(
    new Map()
  );
  // 记录已提示过「PR 已合并」Toast 的会话，避免来回切换重复弹窗
  const mergedToastShownRef = useRef<Set<string>>(new Set());
  const initControllersRef = useRef<Map<string, AbortController>>(new Map());

  // 优先绑定正在新建中的会话，避免在旧会话页点击「新建会话」时 activeChat 仍停留在旧会话
  const activeBindThreadId = creatingThreadId ?? routeThreadId;
  const activeBindThreadIdRef = useRef<string | null>(activeBindThreadId);
  activeBindThreadIdRef.current = activeBindThreadId;

  const setSessionInitializingFlag = useCallback(
    (threadId: string, active: boolean) => {
      setInitializingThreadIds((prev) => {
        const has = prev.has(threadId);
        if (has === active) return prev;
        const next = new Set(prev);
        if (active) {
          next.add(threadId);
        } else {
          next.delete(threadId);
        }
        return next;
      });
    },
    []
  );

  // 等待 router.push 真正落地到新建会话路由后再释放 creatingThreadId，消除过渡帧回跳旧路由的竞态
  useEffect(() => {
    if (creatingThreadId && routeThreadId === creatingThreadId) {
      if (pendingCreateNavigationRef.current === creatingThreadId) {
        pendingCreateNavigationRef.current = null;
      }
      setCreatingThreadId(null);
    }
  }, [creatingThreadId, routeThreadId]);

  /**
   * 原子更新指定会话在 TanStack Query 缓存中的快照（前台/后台会话通用）。
   */
  const updateQueryCacheSnapshot = useCallback(
    (
      threadId: string,
      patch?: {
        session?: SessionItem;
        sessionPatch?: Partial<SessionItem>;
        messages?: CloudForgeUIMessage[];
        changedFiles?: SessionDetailSnapshot["changedFiles"];
        diff?: string;
        branchChangedFiles?: SessionDetailSnapshot["branchChangedFiles"];
        branchDiff?: string;
        unpushedCommitCount?: number;
        branchCommitCount?: number;
        suggestedCommitMessage?: string;
        pendingInterrupt?: AgentInterruptPayload | null;
        sandboxMeta?: SandboxMeta | null;
        prState?: SessionDetailSnapshot["prState"];
        repoContext?: RepoContextSummary | null;
        contextStatus?: ContextStatusData | null;
      }
    ) => {
      const state = storeApi.getState();
      const existing = queryClient.getQueryData<SessionDetailSnapshot>(
        conversationQueryKey(threadId)
      );
      const storeSession = state.sessions.find((s) => s.id === threadId);
      const baseSession = patch?.session ?? storeSession ?? existing?.session;
      if (!baseSession) return;

      const nextSession: SessionItem = patch?.sessionPatch
        ? { ...baseSession, ...patch.sessionPatch }
        : baseSession;

      const poolChat = chatPoolRef.current.get(threadId)?.chat;
      const isCurrent = state.threadId === threadId;

      const nextMessages =
        patch?.messages ??
        (poolChat && poolChat.messages.length > 0
          ? [...poolChat.messages]
          : existing?.messages ?? []);

      const snapshot: SessionDetailSnapshot = {
        session: nextSession,
        messages: nextMessages,
        changedFiles:
          patch?.changedFiles !== undefined
            ? patch.changedFiles
            : isCurrent
              ? state.changedFiles
              : (existing?.changedFiles ?? []),
        diff:
          patch?.diff !== undefined
            ? patch.diff
            : isCurrent
              ? state.diffText
              : (existing?.diff ?? ""),
        branchChangedFiles:
          patch?.branchChangedFiles !== undefined
            ? patch.branchChangedFiles
            : isCurrent
              ? state.branchChangedFiles
              : (existing?.branchChangedFiles ?? []),
        branchDiff:
          patch?.branchDiff !== undefined
            ? patch.branchDiff
            : isCurrent
              ? state.branchDiffText
              : (existing?.branchDiff ?? ""),
        unpushedCommitCount:
          patch?.unpushedCommitCount !== undefined
            ? patch.unpushedCommitCount
            : isCurrent
              ? state.unpushedCommitCount
              : (existing?.unpushedCommitCount ?? 0),
        branchCommitCount:
          patch?.branchCommitCount !== undefined
            ? patch.branchCommitCount
            : isCurrent
              ? state.branchCommitCount
              : (existing?.branchCommitCount ?? 0),
        suggestedCommitMessage:
          patch?.suggestedCommitMessage !== undefined
            ? patch.suggestedCommitMessage
            : isCurrent
              ? state.suggestedCommitMessage
              : (existing?.suggestedCommitMessage ?? ""),
        pendingInterrupt:
          patch?.pendingInterrupt !== undefined
            ? patch.pendingInterrupt
            : isCurrent
              ? state.pendingInterrupt
              : (existing?.pendingInterrupt ?? null),
        sandboxMeta:
          patch?.sandboxMeta !== undefined
            ? patch.sandboxMeta
            : isCurrent
              ? state.sandboxMeta
              : (existing?.sandboxMeta ?? null),
        activeRun: null,
        prState:
          patch?.prState !== undefined
            ? patch.prState
            : isCurrent
              ? state.activePrState
              : (nextSession.prState ?? existing?.prState ?? null),
        repoContext:
          patch?.repoContext !== undefined
            ? patch.repoContext
            : (state.repoContextByThread[threadId] ?? existing?.repoContext ?? null),
        contextStatus:
          patch?.contextStatus !== undefined
            ? patch.contextStatus
            : (state.contextStatusByThread[threadId] ??
              existing?.contextStatus ??
              null),
      };

      lastWrittenSnapshotsRef.current.set(threadId, snapshot);
      queryClient.setQueryData(conversationQueryKey(threadId), snapshot);
    },
    [queryClient, storeApi]
  );

  const pruneIdleChatInstances = useCallback((keepThreadId: string | null) => {
    const pool = chatPoolRef.current;
    const now = Date.now();

    // 兜底回收 1：非 busy 且超过 TTL 未被访问的实例一律回收（不依赖池是否超上限）
    for (const entry of Array.from(pool.values())) {
      if (entry.threadId === keepThreadId) continue;
      if (isChatBusy(entry.chat)) continue;
      if (now - entry.lastTouchedAt < IDLE_CHAT_TTL_MS) continue;
      entry.unsubscribeMessages();
      pool.delete(entry.threadId);
    }

    // 兜底回收 2：池超出上限时按最近访问时间 LRU 淘汰空闲实例
    if (pool.size <= MAX_IDLE_CHAT_INSTANCES) return;

    const idleEntries = Array.from(pool.values())
      .filter(
        (entry) =>
          entry.threadId !== keepThreadId && !isChatBusy(entry.chat)
      )
      .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);

    let excess = pool.size - MAX_IDLE_CHAT_INSTANCES;
    for (const entry of idleEntries) {
      if (excess <= 0) break;
      entry.unsubscribeMessages();
      pool.delete(entry.threadId);
      excess -= 1;
    }
  }, []);

  const transport = useMemo(
    () =>
      new TriggerChatTransport({
        onRunStarted: ({ threadId, runId }) => {
          const store = storeApi.getState();
          if (threadId) {
            truncatedStreamThreadsRef.current.delete(threadId);
            store.patchLocalSession(threadId, {
              status: "running",
              activeRunId: runId,
              updatedAt: Date.now(),
            });
            updateQueryCacheSnapshot(threadId, {
              sessionPatch: {
                status: "running",
                activeRunId: runId,
                updatedAt: Date.now(),
              },
            });
          }
          // 按 thread 分片登记活跃 Run：前台/后台会话都能被正确收敛与取消
          if (threadId) {
            store.setActiveRunId(threadId, runId);
          }
        },
        onStreamTruncated: ({ threadId }) => {
          if (!threadId) return;
          truncatedStreamThreadsRef.current.add(threadId);
          dirtyThreadsRef.current.add(threadId);
        },
        onRunClosed: ({ threadId, runId }) => {
          if (!threadId) return;
          const store = storeApi.getState();
          // 只比对目标 thread 分片上的 Run，去掉对「当前选中会话」的依赖，后台会话的 Run 也能正确收敛
          if (store.activeRunIdByThread[threadId] === runId) {
            store.setActiveRunId(threadId, null);
          }
        },
        onPrBlocked: ({ threadId, code, prUrl, prNumber }) => {
          const store = storeApi.getState();
          const nextStatus = code === "PR_MERGED" ? "pr_merged" : "pr_closed";
          const nextPrState = code === "PR_MERGED" ? "merged" : "closed";

          if (threadId) {
            dirtyThreadsRef.current.add(threadId);
            const sessionPatch: Partial<SessionItem> = {
              status: nextStatus,
              prState: nextPrState,
              sandboxId: null,
              activeRunId: null,
              ...(prUrl ? { prUrl } : {}),
              ...(prNumber ? { prNumber } : {}),
            };
            store.patchLocalSession(threadId, sessionPatch);
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              sandboxMeta: null,
              pendingInterrupt: null,
              prState: nextPrState,
            });
          }

          if (store.threadId === threadId) {
            store.setSandboxMeta(null);
            store.setActivePrInfo({
              prUrl: prUrl ?? store.activePrUrl,
              prNumber: prNumber ?? store.activePrNumber,
              prState: nextPrState,
            });
            if (code === "PR_MERGED") {
              store.pushToast({
                kind: "info",
                position: "top-center",
                durationMs: 6000,
                text: prNumber
                  ? `PR #${prNumber} 已合并，当前会话已完成并销毁沙箱，无法继续修改。`
                  : "该会话关联的 PR 已合并，当前会话已完成，无法继续修改。",
              });
            } else {
              store.setClosedPrDialogOpen(true);
            }
          }
        },
      }),
    [storeApi, updateQueryCacheSnapshot]
  );

  // 空闲占位 Chat 实例（位于首页 `/` 时使用）
  const idleChat = useMemo(
    () =>
      new Chat<CloudForgeUIMessage>({
        id: "__cloudforge_idle__",
        transport,
      }),
    [transport]
  );

  // 「线程已绑定但池中实例尚未在 effect 中创建」时使用的占位 Chat 实例：
  // 不注册任何订阅，仅在首个过渡帧占位，等 effect 创建出真实实例后立即被替换
  const pendingChat = useMemo(
    () =>
      new Chat<CloudForgeUIMessage>({
        id: "__cloudforge_pending__",
        transport,
      }),
    [transport]
  );

  const getOrCreateChat = useCallback(
    (threadId: string): Chat<CloudForgeUIMessage> => {
      const existing = chatPoolRef.current.get(threadId);
      if (existing) {
        existing.lastTouchedAt = Date.now();
        return existing.chat;
      }

      const cachedMessages =
        queryClient.getQueryData<SessionDetailSnapshot>(
          conversationQueryKey(threadId)
        )?.messages ?? [];

      const chat = new Chat<CloudForgeUIMessage>({
        id: threadId,
        transport,
        messages: cachedMessages,
        onData: (part) => {
          const store = storeApi.getState();
          const isCurrent = store.threadId === threadId;

          if (part.type === "data-meta") {
            if (isCurrent) {
              store.applyMeta(part.data);
            }
            return;
          }

          if (part.type === "data-sandbox") {
            const sessionPatch: Partial<SessionItem> = {
              sandboxId: part.data.sandboxId,
              baseBranch: part.data.baseBranch,
              workBranch: part.data.workBranch,
            };
            store.patchLocalSession(threadId, sessionPatch);
            if (isCurrent) {
              store.setSandboxMeta(part.data);
            }
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              sandboxMeta: part.data,
              messages: [...chat.messages],
            });
            return;
          }

          if (part.type === "data-repo-context") {
            store.setRepoContext(threadId, part.data);
            updateQueryCacheSnapshot(threadId, {
              repoContext: part.data,
            });
            return;
          }

          if (part.type === "data-context-status") {
            store.setContextStatus(threadId, part.data);
            updateQueryCacheSnapshot(threadId, {
              contextStatus: part.data,
            });
            return;
          }

          if (part.type === "data-diff") {
            const nextFiles = part.data.changedFiles ?? [];
            const nextDiff = part.data.diff ?? "";
            const nextBranchFiles =
              part.data.branchChangedFiles !== undefined
                ? part.data.branchChangedFiles
                : nextFiles;
            const nextBranchDiff =
              part.data.branchDiff !== undefined
                ? part.data.branchDiff
                : nextDiff;
            const nextUnpushedCount = part.data.unpushedCommitCount ?? 0;
            const nextBranchCommitCount = part.data.branchCommitCount ?? 0;
            const nextSuggestedMsg = part.data.suggestedCommitMessage;

            const hasAnyDiff =
              nextFiles.length > 0 ||
              Boolean(nextDiff.trim()) ||
              nextBranchFiles.length > 0 ||
              Boolean(nextBranchDiff.trim()) ||
              nextUnpushedCount > 0;
            if (isCurrent) {
              store.applyDiff({
                changedFiles: nextFiles,
                diffText: nextDiff,
                branchChangedFiles: nextBranchFiles,
                branchDiffText: nextBranchDiff,
                unpushedCommitCount: nextUnpushedCount,
                branchCommitCount: nextBranchCommitCount,
                ...(nextSuggestedMsg !== undefined
                  ? { suggestedCommitMessage: nextSuggestedMsg }
                  : {}),
                autoOpenPanel: true,
              });
            } else if (hasAnyDiff) {
              store.setRightPanelTab("diff", threadId);
            }
            updateQueryCacheSnapshot(threadId, {
              changedFiles: nextFiles,
              diff: nextDiff,
              branchChangedFiles: nextBranchFiles,
              branchDiff: nextBranchDiff,
              unpushedCommitCount: nextUnpushedCount,
              branchCommitCount: nextBranchCommitCount,
              ...(nextSuggestedMsg !== undefined
                ? { suggestedCommitMessage: nextSuggestedMsg }
                : {}),
              messages: [...chat.messages],
            });
            return;
          }

          if (part.type === "data-interrupt") {
            const payload = part.data.payload;
            const nextStatus =
              payload.kind === "clarification"
                ? "awaiting_clarification"
                : payload.kind === "plan_review"
                  ? "awaiting_plan_review"
                  : "awaiting_approval";
            const now = Date.now();

            if (isCurrent) {
              store.applyInterrupt(payload);
            } else {
              if (payload.kind === "publish_pr") {
                store.setRightPanelTab("diff", threadId);
              }
              store.patchLocalSession(threadId, {
                status: nextStatus,
                activeRunId: null,
                updatedAt: now,
                ...(payload.kind === "publish_pr" && payload.existingPrNumber
                  ? {
                      prNumber: payload.existingPrNumber,
                      prUrl: payload.existingPrUrl ?? undefined,
                      prState: "open",
                    }
                  : {}),
              });
            }

            updateQueryCacheSnapshot(threadId, {
              sessionPatch: {
                status: nextStatus,
                activeRunId: null,
                updatedAt: now,
              },
              pendingInterrupt: payload,
              ...(payload.kind === "publish_pr"
                ? {
                    changedFiles: payload.changedFiles ?? [],
                    diff: payload.diff ?? "",
                    ...(payload.branchChangedFiles !== undefined
                      ? { branchChangedFiles: payload.branchChangedFiles }
                      : {}),
                    ...(payload.branchDiff !== undefined
                      ? { branchDiff: payload.branchDiff }
                      : {}),
                    ...(payload.unpushedCommitCount !== undefined
                      ? { unpushedCommitCount: payload.unpushedCommitCount }
                      : {}),
                    ...(payload.branchCommitCount !== undefined
                      ? { branchCommitCount: payload.branchCommitCount }
                      : {}),
                    ...(payload.suggestedCommitMessage !== undefined
                      ? {
                          suggestedCommitMessage:
                            payload.suggestedCommitMessage,
                        }
                      : {}),
                  }
                : {}),
              messages: [...chat.messages],
            });
            void store.loadSessions();
            return;
          }

          if (part.type === "data-subagent") {
            store.upsertSubagentCard(threadId, part.data);
            if (
              part.data.status === "completed" ||
              part.data.status === "failed" ||
              part.data.status === "aborted"
            ) {
              void queryClient.invalidateQueries({
                queryKey: ["subagent-detail", threadId, part.data.subagentId],
              });
            }
            return;
          }

          if (part.type === "data-subagent-trace") {
            store.appendSubagentTraceEvent(threadId, part.data);
            return;
          }

          if (part.type === "data-plan-doc") {
            if (store.previewPlanDocByThread[threadId]) {
              store.openPlanDocPreview(part.data, threadId);
            }
            return;
          }

          if (part.type === "data-pr") {
            const sessionPatch: Partial<SessionItem> = {
              status: "pr_open",
              prUrl: part.data.prUrl,
              prNumber: part.data.prNumber,
              prState: "open",
              updatedAt: Date.now(),
            };
            if (isCurrent) {
              store.setActivePrInfo({
                prUrl: part.data.prUrl,
                prNumber: part.data.prNumber,
                prState: "open",
              });
            }
            store.patchLocalSession(threadId, sessionPatch);
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              prState: "open",
              pendingInterrupt: null,
              changedFiles: [],
              diff: "",
              unpushedCommitCount: 0,
              messages: [...chat.messages],
            });
            void store.loadSessions();
          }
        },
        onFinish: ({ isAbort, isError }) => {
          const store = storeApi.getState();
          const isCurrent = store.threadId === threadId;

          if (isCurrent) {
            store.finishTurn({ isAbort, isError });
          }

          const wasTruncated = truncatedStreamThreadsRef.current.delete(threadId);
          void queryClient.invalidateQueries({
            queryKey: ["subagent-detail", threadId],
          });

          if (isAbort || isError || wasTruncated) {
            dirtyThreadsRef.current.add(threadId);
          } else {
            dirtyThreadsRef.current.delete(threadId);
          }

          const latestSession = storeApi
            .getState()
            .sessions.find((s) => s.id === threadId);
          const nextStatus =
            !isAbort &&
            !isError &&
            !wasTruncated &&
            latestSession?.status === "running"
              ? latestSession.prNumber
                ? "pr_open"
                : "ready"
              : latestSession?.status;

          if (nextStatus && nextStatus !== latestSession?.status) {
            storeApi.getState().patchLocalSession(threadId, {
              status: nextStatus,
              activeRunId: null,
              updatedAt: Date.now(),
            });
          }

          updateQueryCacheSnapshot(threadId, {
            sessionPatch: {
              ...(nextStatus ? { status: nextStatus } : {}),
              activeRunId: null,
              updatedAt: Date.now(),
            },
            messages: [...chat.messages],
          });

          if (wasTruncated) {
            void queryClient.invalidateQueries({
              queryKey: conversationQueryKey(threadId),
              exact: true,
            });
          }

          pruneIdleChatInstances(storeApi.getState().threadId);
          void storeApi.getState().loadSessions();
        },
        onError: () => {
          const store = storeApi.getState();
          dirtyThreadsRef.current.add(threadId);
          // 只清理出错会话自身的活跃 Run 分片
          store.setActiveRunId(threadId, null);
          store.patchLocalSession(threadId, {
            status: "failed",
            activeRunId: null,
            updatedAt: Date.now(),
          });
          updateQueryCacheSnapshot(threadId, {
            sessionPatch: {
              status: "failed",
              activeRunId: null,
              updatedAt: Date.now(),
            },
            messages: [...chat.messages],
          });
          void store.loadSessions();
        },
      });

      // 实时流式增量按 300ms 节流同步进对应会话的 TanStack Query 缓存（前后台会话统一生效）
      const unsubscribeMessages = chat["~registerMessagesCallback"](() => {
        if (chat.messages.length === 0) return;
        updateQueryCacheSnapshot(threadId, {
          messages: [...chat.messages],
        });
      }, STREAM_CACHE_SYNC_THROTTLE_MS);

      chatPoolRef.current.set(threadId, {
        threadId,
        chat,
        unsubscribeMessages,
        lastTouchedAt: Date.now(),
      });

      pruneIdleChatInstances(threadId);
      return chat;
    },
    [pruneIdleChatInstances, queryClient, storeApi, transport, updateQueryCacheSnapshot]
  );

  const disposeChatInstance = useCallback((threadId: string) => {
    const entry = chatPoolRef.current.get(threadId);
    if (!entry) return;
    entry.unsubscribeMessages();
    if (isChatBusy(entry.chat)) {
      void entry.chat.stop();
    }
    chatPoolRef.current.delete(threadId);
  }, []);

  const disposeAllChatInstances = useCallback(() => {
    for (const entry of chatPoolRef.current.values()) {
      entry.unsubscribeMessages();
      if (isChatBusy(entry.chat)) {
        void entry.chat.stop();
      }
    }
    chatPoolRef.current.clear();
  }, []);

  const [, setPoolVersion] = useState(0);

  // 渲染期只做纯读取：绝不在 render 阶段 new Chat / 注册订阅
  // （React 并发渲染、StrictMode 双调用或被丢弃的 render 都会留下多余实例，其订阅仍会持续往全局 QueryCache 写数据）
  const poolChatForActiveThread = activeBindThreadId
    ? chatPoolRef.current.get(activeBindThreadId)?.chat
    : undefined;
  const activeChat =
    activeBindThreadId === null
      ? idleChat
      : (poolChatForActiveThread ?? pendingChat);

  // 真正创建实例并写入池的动作挪到 effect 中，创建后借助一次版本号更新让本组件拿到实例
  useEffect(() => {
    if (!activeBindThreadId) return;
    const existed = chatPoolRef.current.has(activeBindThreadId);
    getOrCreateChat(activeBindThreadId);
    if (!existed) {
      setPoolVersion((prev) => prev + 1);
    }
  }, [activeBindThreadId, getOrCreateChat]);

  const {
    messages,
    status,
    error,
    sendMessage,
    resumeStream,
    stop,
    setMessages,
    clearError,
  } = useChat<CloudForgeUIMessage>({
    chat: activeChat,
    throttle: 50,
  });

  const running = status === "submitted" || status === "streaming";
  const runningRef = useRef(running);
  runningRef.current = running;

  // 仅当存在「未在本标签页池中活跃消费流」的后台运行中会话（如跨标签/刷新前遗留）时，轻度轮询刷新左侧状态徽章
  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const hasUntrackedBackgroundRunningSession = () => {
      const state = storeApi.getState();
      return state.sessions.some((s) => {
        if (s.id === state.threadId) return false;
        if (s.status !== "running" && !s.activeRunId) return false;
        const poolEntry = chatPoolRef.current.get(s.id);
        return !isChatBusy(poolEntry?.chat);
      });
    };

    const syncPolling = () => {
      const shouldPoll = hasUntrackedBackgroundRunningSession();
      if (shouldPoll && pollTimer === null) {
        pollTimer = setInterval(() => {
          if (document.visibilityState !== "visible") return;
          if (!hasUntrackedBackgroundRunningSession()) {
            if (pollTimer !== null) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            return;
          }
          void storeApi.getState().loadSessions();
        }, 5000);
      } else if (!shouldPoll && pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        hasUntrackedBackgroundRunningSession()
      ) {
        void storeApi.getState().loadSessions();
      }
    };

    syncPolling();
    const unsubscribe = storeApi.subscribe(syncPolling);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
    };
  }, [storeApi]);

  const isInitializingSession = useCallback(
    (threadId: string) =>
      initializingThreadIds.has(threadId) ||
      initControllersRef.current.has(threadId),
    [initializingThreadIds]
  );

  const isThreadStreaming = useCallback((threadId: string) => {
    const entry = chatPoolRef.current.get(threadId);
    return isChatBusy(entry?.chat);
  }, []);

  const shouldBypassServerCache = useCallback(
    (threadId: string) => {
      if (dirtyThreadsRef.current.has(threadId)) return true;
      const meta = storeApi
        .getState()
        .sessions.find((s) => s.id === threadId);
      return Boolean(
        meta && (meta.status === "running" || Boolean(meta.activeRunId))
      );
    },
    [storeApi]
  );

  const waitForPendingDispatch = useCallback(
    async (threadId: string) => {
      await transport.waitForPendingDispatch(threadId);
    },
    [transport]
  );

  /**
   * 侧边栏鼠标悬停/聚焦预取：同时预加载 TimelineRow 代码分片与 TanStack Query 会话缓存（30s 去重）。
   */
  const prefetchConversation = useCallback(
    (sessionId: string) => {
      preloadTimelineRow();
      if (initControllersRef.current.has(sessionId)) return;
      if (isChatBusy(chatPoolRef.current.get(sessionId)?.chat)) return;
      void queryClient.prefetchQuery({
        queryKey: conversationQueryKey(sessionId),
        queryFn: ({ signal }) => fetchConversationDetail(sessionId, { signal }),
        staleTime: PREFETCH_STALE_TIME_MS,
      });
    },
    [queryClient]
  );

  /**
   * 侧边栏点击 `<Link href="/conversations/[id]">` 瞬间执行：
   * - **不再中断旧会话的流**：旧会话的 `Chat` 实例继续在后台消费 Trigger.dev 实时流并实时更新 QueryCache；
   * - 目标会话若已在池中或 QueryCache 中，0ms 同步切换 Zustand 元信息与 Diff/中断状态。
   */
  const prepareSessionSwitch = useCallback(
    (targetSessionId: string) => {
      const store = storeApi.getState();
      if (store.threadId === targetSessionId) {
        store.setSidebarOpen(false);
        return;
      }

      // 将离开的会话当前状态再刷一次入 QueryCache（不断流）
      if (store.threadId) {
        const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
        updateQueryCacheSnapshot(store.threadId, {
          ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
        });
      }

      const targetChat = getOrCreateChat(targetSessionId);
      const cached = queryClient.getQueryData<SessionDetailSnapshot>(
        conversationQueryKey(targetSessionId)
      );
      const localMeta = store.sessions.find((s) => s.id === targetSessionId);

      if (cached) {
        const mergedSession =
          localMeta && localMeta.updatedAt > cached.session.updatedAt
            ? localMeta
            : cached.session;
        store.hydrateActiveSession({
          session: mergedSession,
          sandboxMeta: cached.sandboxMeta,
          changedFiles: cached.changedFiles ?? [],
          diffText: cached.diff ?? "",
          branchChangedFiles: cached.branchChangedFiles ?? [],
          branchDiffText: cached.branchDiff ?? "",
          unpushedCommitCount: cached.unpushedCommitCount ?? 0,
          branchCommitCount: cached.branchCommitCount ?? 0,
          suggestedCommitMessage: cached.suggestedCommitMessage ?? "",
          pendingInterrupt: cached.pendingInterrupt ?? null,
          repoContext: cached.repoContext ?? null,
          contextStatus: cached.contextStatus ?? null,
        });
        if (cached.messages.length > 0) {
          store.syncSubagentCardsFromCards(
            targetSessionId,
            extractSubagentCardsFromMessages(cached.messages)
          );
        }
        if (!isChatBusy(targetChat) && cached.messages.length > 0) {
          targetChat.messages = cached.messages;
        }
        return;
      }

      if (localMeta) {
        const localSandboxMeta =
          localMeta.sandboxId && localMeta.workBranch
            ? {
                sandboxId: localMeta.sandboxId,
                repoFullName: localMeta.repoFullName,
                baseBranch: localMeta.baseBranch || "main",
                workBranch: localMeta.workBranch,
              }
            : null;
        store.hydrateActiveSession({
          session: localMeta,
          sandboxMeta: localSandboxMeta,
          changedFiles: [],
          diffText: "",
          pendingInterrupt: null,
        });
      }
    },
    [getOrCreateChat, queryClient, storeApi, updateQueryCacheSnapshot]
  );

  /**
   * 由 `ConversationRouteView` 中的 `useQuery` 回调同步到 Zustand 与目标 `Chat` 实例：
   * - 若目标 `Chat` 实例正在后台/前台消费实时流，绝不用较旧的 HTTP 快照覆盖流式进度；
   * - 若是硬刷新后检测到 `data.activeRun`，自动挂载目标 `Chat` 实例重连 Trigger.dev 流。
   */
  const syncConversationSnapshot = useCallback(
    (
      data: SessionDetailSnapshot,
      options?: { isFreshServerData?: boolean }
    ) => {
      const sessionId = data.session.id;
      const store = storeApi.getState();

      // 正在新建另一个会话并等待跳转时，绝不允许旧路由快照抢占或覆写全局激活会话状态
      if (
        pendingCreateNavigationRef.current &&
        pendingCreateNavigationRef.current !== sessionId
      ) {
        return;
      }

      if (initControllersRef.current.has(sessionId)) {
        return;
      }

      // 若该快照不属于当前绑定路由（例如路由切换间隙旧页面刚返回的请求），仅更新列表元信息，禁止覆写活跃会话
      const boundThreadId = activeBindThreadIdRef.current;
      if (boundThreadId && boundThreadId !== sessionId) {
        store.upsertLocalSession(data.session);
        return;
      }

      const targetChat = getOrCreateChat(sessionId);

      // 目标会话正在本标签页实时消费流，直接以活 Chat 实例为准，禁止覆盖
      if (isChatBusy(targetChat)) {
        if (store.threadId !== sessionId) {
          store.hydrateActiveSession({
            session: data.session,
            sandboxMeta: data.sandboxMeta,
            changedFiles: data.changedFiles ?? [],
            diffText: data.diff ?? "",
            branchChangedFiles: data.branchChangedFiles ?? [],
            branchDiffText: data.branchDiff ?? "",
            unpushedCommitCount: data.unpushedCommitCount ?? 0,
            branchCommitCount: data.branchCommitCount ?? 0,
            suggestedCommitMessage: data.suggestedCommitMessage ?? "",
            pendingInterrupt: data.pendingInterrupt ?? null,
            repoContext: data.repoContext ?? null,
            contextStatus: data.contextStatus ?? null,
          });
        }
        return;
      }

      // 忽略本 Hook 刚为当前活跃会话写入 QueryCache 或已水合过的同一份引用，避免重复水合打断用户输入
      if (
        store.threadId === sessionId &&
        (lastWrittenSnapshotsRef.current.get(sessionId) === data ||
          lastHydratedSnapshotsRef.current.get(sessionId) === data)
      ) {
        if (options?.isFreshServerData && !data.activeRun) {
          dirtyThreadsRef.current.delete(sessionId);
        }
        return;
      }

      lastHydratedSnapshotsRef.current.set(sessionId, data);

      const latest = storeApi.getState();
      latest.upsertLocalSession(data.session);
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        latest.syncSubagentCardsFromCards(
          sessionId,
          extractSubagentCardsFromMessages(data.messages)
        );
      }
      latest.hydrateActiveSession({
        session: data.session,
        sandboxMeta: data.sandboxMeta,
        changedFiles: data.changedFiles ?? [],
        diffText: data.diff ?? "",
        branchChangedFiles: data.branchChangedFiles ?? [],
        branchDiffText: data.branchDiff ?? "",
        unpushedCommitCount: data.unpushedCommitCount ?? 0,
        branchCommitCount: data.branchCommitCount ?? 0,
        suggestedCommitMessage: data.suggestedCommitMessage ?? "",
        pendingInterrupt: data.pendingInterrupt ?? null,
        repoContext: data.repoContext ?? null,
        contextStatus: data.contextStatus ?? null,
      });

      const resolvedPrState = data.prState ?? data.session.prState ?? null;
      if (
        resolvedPrState === "merged" &&
        !mergedToastShownRef.current.has(sessionId)
      ) {
        mergedToastShownRef.current.add(sessionId);
        latest.pushToast({
          kind: "info",
          position: "top-center",
          durationMs: 6000,
          text: data.session.prNumber
            ? `PR #${data.session.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改。`
            : "该会话关联的 PR 已合并，当前会话已完成，禁止继续修改。",
        });
      }

      if (data.activeRun) {
        dirtyThreadsRef.current.add(sessionId);
        if (!isSameMessageList(targetChat.messages, data.messages)) {
          targetChat.messages = data.messages;
        }
        transport.setReconnectRun(sessionId, data.activeRun);
        latest.setActiveRunId(sessionId, data.activeRun.runId);
        void targetChat.resumeStream({ body: { threadId: sessionId } });
      } else {
        transport.setReconnectRun(sessionId, null);
        if (options?.isFreshServerData) {
          dirtyThreadsRef.current.delete(sessionId);
        }
        if (!isSameMessageList(targetChat.messages, data.messages)) {
          targetChat.messages = data.messages;
        }
      }
    },
    [getOrCreateChat, storeApi, transport]
  );

  /**
   * 位于首页 `/` 时清理当前激活会话状态（后台运行中的会话 `Chat` 实例继续运行，不被中断）。
   */
  const activateHomeRoute = useCallback(() => {
    if (pendingCreateNavigationRef.current) return;
    const store = storeApi.getState();
    if (!store.threadId) return;

    const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
    updateQueryCacheSnapshot(store.threadId, {
      ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
    });
    store.clearActiveSession();
  }, [storeApi, updateQueryCacheSnapshot]);

  const createSession = useCallback(
    async (repo: AuthorizedRepository, customBaseBranch?: string) => {
      const store = storeApi.getState();
      if (store.threadId) {
        const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
        updateQueryCacheSnapshot(store.threadId, {
          ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
        });
      }

      const threadId = crypto.randomUUID();
      const shortId =
        threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
      const baseBranch = customBaseBranch?.trim() || repo.defaultBranch;
      const maxExistingUpdatedAt = store.sessions.reduce(
        (max, item) => (item.updatedAt > max ? item.updatedAt : max),
        0
      );
      const now = Math.max(Date.now(), maxExistingUpdatedAt + 1);

      const optimisticSession: SessionItem = {
        id: threadId,
        repoFullName: repo.fullName,
        baseBranch,
        workBranch: `codex/${shortId}`,
        sandboxId: null,
        taskPrompt: "新会话",
        status: "initializing",
        prUrl: null,
        prNumber: null,
        createdAt: now,
        updatedAt: now,
      };

      pendingCreateNavigationRef.current = threadId;
      activeBindThreadIdRef.current = threadId;
      setCreatingThreadId(threadId);
      dirtyThreadsRef.current.add(threadId);
      store.setNewSessionDialogOpen(false);
      getOrCreateChat(threadId).messages = [];
      store.activateNewSession(
        optimisticSession,
        `正在为 ${repo.fullName} 分配 E2B Firecracker 云端沙箱...`
      );
      updateQueryCacheSnapshot(threadId, {
        session: optimisticSession,
        messages: [],
        sandboxMeta: null,
        changedFiles: [],
        diff: "",
        branchChangedFiles: [],
        branchDiff: "",
        unpushedCommitCount: 0,
        branchCommitCount: 0,
        suggestedCommitMessage: "",
        pendingInterrupt: null,
        prState: null,
      });

      const controller = new AbortController();
      initControllersRef.current.set(threadId, controller);
      setSessionInitializingFlag(threadId, true);
      let didNavigateToConversation = false;

      try {
        const res = await fetch("/api/agent/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: threadId,
            repoFullName: repo.fullName,
            baseBranch,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(payload.error || `创建会话失败 (HTTP ${res.status})`);
        }

        const reader = res.body?.getReader();
        if (!reader) {
          throw new Error("服务端未返回初始化进度流");
        }

        const decoder = new TextDecoder();
        let buffer = "";

        const handleEvent = (ev: SessionStreamEvent) => {
          const latest = storeApi.getState();
          const isActive =
            latest.threadId === threadId ||
            activeBindThreadIdRef.current === threadId;
          const localExisting = latest.sessions.find((s) => s.id === threadId);

          if (ev.type === "created" && ev.session) {
            // 保留单调递增时间戳，避免客户端与服务端时钟偏差把刚创建的会话挤到第二位
            const mergedCreated: SessionItem = {
              ...ev.session,
              createdAt: Math.max(
                ev.session.createdAt,
                localExisting?.createdAt ?? 0
              ),
              updatedAt: Math.max(
                ev.session.updatedAt,
                localExisting?.updatedAt ?? 0
              ),
            };
            latest.upsertLocalSession(mergedCreated);
            updateQueryCacheSnapshot(threadId, {
              session: mergedCreated,
              messages: [],
              sandboxMeta: null,
            });
            if (!didNavigateToConversation) {
              didNavigateToConversation = true;
              router.push(`/conversations/${encodeURIComponent(threadId)}`);
            }
            return;
          }

          if (ev.type === "status") {
            const nextStatus =
              ev.phase === "cloning" ? "cloning" : "initializing";
            latest.patchLocalSession(threadId, {
              status: nextStatus,
              ...(ev.sandboxId ? { sandboxId: ev.sandboxId } : {}),
              updatedAt: Math.max(Date.now(), localExisting?.updatedAt ?? 0),
            });
            if (isActive && ev.message) {
              latest.setSessionInitState(nextStatus, ev.message);
            }
            return;
          }

          if (ev.type === "ready" && ev.session) {
            const mergedReady: SessionItem = {
              ...ev.session,
              createdAt: Math.max(
                ev.session.createdAt,
                localExisting?.createdAt ?? 0
              ),
              updatedAt: Math.max(
                ev.session.updatedAt,
                localExisting?.updatedAt ?? 0,
                Date.now()
              ),
            };
            latest.upsertLocalSession(mergedReady);
            dirtyThreadsRef.current.delete(threadId);
            if (isActive) {
              if (latest.threadId !== threadId) {
                latest.hydrateActiveSession({
                  session: mergedReady,
                  sandboxMeta: ev.sandboxMeta ?? null,
                  changedFiles: [],
                  diffText: "",
                  pendingInterrupt: null,
                });
              } else if (ev.sandboxMeta) {
                latest.setSandboxMeta(ev.sandboxMeta);
              }
              latest.setSessionInitState(
                "ready",
                `E2B 沙箱已就绪（${mergedReady.repoFullName} · ${mergedReady.workBranch ?? ""}），可直接提问、使用 /plan 规划或改代码`
              );
            }
            updateQueryCacheSnapshot(threadId, {
              session: mergedReady,
              sandboxMeta: ev.sandboxMeta ?? null,
            });
            return;
          }

          if (ev.type === "error") {
            const errMsg = ev.error || "初始化 E2B 云端沙箱失败";
            latest.patchLocalSession(threadId, {
              status: "failed",
              updatedAt: Math.max(Date.now(), localExisting?.updatedAt ?? 0),
            });
            if (isActive) {
              latest.setSessionInitState("error", errMsg);
            }
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              handleEvent(JSON.parse(trimmed) as SessionStreamEvent);
            } catch {
              // 忽略非 JSON 行
            }
          }
        }

        if (buffer.trim()) {
          try {
            handleEvent(JSON.parse(buffer.trim()) as SessionStreamEvent);
          } catch {
            // 忽略尾部残片
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        const msg =
          err instanceof Error ? err.message : "初始化 E2B 云端沙箱失败";
        const latest = storeApi.getState();
        const localExisting = latest.sessions.find((s) => s.id === threadId);
        latest.patchLocalSession(threadId, {
          status: "failed",
          updatedAt: Math.max(Date.now(), localExisting?.updatedAt ?? 0),
        });
        if (
          latest.threadId === threadId ||
          activeBindThreadIdRef.current === threadId
        ) {
          latest.setSessionInitState("error", msg);
        }
      } finally {
        if (!didNavigateToConversation) {
          if (pendingCreateNavigationRef.current === threadId) {
            pendingCreateNavigationRef.current = null;
          }
          setCreatingThreadId((prev) => (prev === threadId ? null : prev));
        }
        initControllersRef.current.delete(threadId);
        setSessionInitializingFlag(threadId, false);
      }
    },
    [
      getOrCreateChat,
      router,
      setSessionInitializingFlag,
      storeApi,
      updateQueryCacheSnapshot,
    ]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const store = storeApi.getState();
      if (store.deletingSessionIds[sessionId]) return;

      store.setDeletingSession(sessionId, true);

      const initController = initControllersRef.current.get(sessionId);
      if (initController) {
        initController.abort();
        initControllersRef.current.delete(sessionId);
        setSessionInitializingFlag(sessionId, false);
      }
      if (pendingCreateNavigationRef.current === sessionId) {
        pendingCreateNavigationRef.current = null;
      }
      setCreatingThreadId((prev) => (prev === sessionId ? null : prev));

      disposeChatInstance(sessionId);
      await transport.waitForPendingDispatch(sessionId);
      transport.setReconnectRun(sessionId, null);

      try {
        const result = await deleteSessionAction(sessionId);
        if (!result.ok) {
          throw new Error(result.error || "删除会话失败");
        }

        queryClient.removeQueries({
          queryKey: conversationQueryKey(sessionId),
          exact: true,
        });
        lastWrittenSnapshotsRef.current.delete(sessionId);
        dirtyThreadsRef.current.delete(sessionId);
        truncatedStreamThreadsRef.current.delete(sessionId);
        mergedToastShownRef.current.delete(sessionId);

        const latest = storeApi.getState();
        latest.removeLocalSession(sessionId);

        if (latest.threadId === sessionId) {
          clearError();
          latest.clearActiveSession();
          router.replace("/");
        }
        latest.pushToast({
          kind: "success",
          text: "已删除会话并销毁对应的 E2B 云端沙箱。",
        });
      } catch (err) {
        storeApi.getState().pushToast({
          kind: "error",
          text: err instanceof Error ? err.message : "删除会话失败",
        });
      } finally {
        storeApi.getState().setDeletingSession(sessionId, false);
      }
    },
    [clearError, disposeChatInstance, queryClient, router, storeApi, transport]
  );

  const logoutAndReset = useCallback(async () => {
    disposeAllChatInstances();
    queryClient.clear();
    lastWrittenSnapshotsRef.current.clear();
    dirtyThreadsRef.current.clear();
    truncatedStreamThreadsRef.current.clear();
    mergedToastShownRef.current.clear();
    clearError();
    setMessages([]);
    await storeApi.getState().logout();
    router.replace("/");
    router.refresh();
  }, [
    clearError,
    disposeAllChatInstances,
    queryClient,
    router,
    setMessages,
    storeApi,
  ]);

  /**
   * 强一致性对齐：确保发消息 / 恢复中断时 Zustand 的激活会话与当前路由绑定的 Chat 实例为同一个 threadId，
   * 彻底杜绝将 A 会话的 threadId / repoUrl 误派发到 B 会话。
   */
  const resolveAlignedActiveTarget = useCallback(() => {
    const current = storeApi.getState();
    const targetThreadId = activeBindThreadIdRef.current ?? current.threadId;
    if (!targetThreadId) {
      return { store: current, targetThreadId: null };
    }

    if (current.threadId !== targetThreadId) {
      const cached = queryClient.getQueryData<SessionDetailSnapshot>(
        conversationQueryKey(targetThreadId)
      );
      const localMeta = current.sessions.find((s) => s.id === targetThreadId);
      const targetSession =
        cached && localMeta && localMeta.updatedAt > cached.session.updatedAt
          ? localMeta
          : (cached?.session ?? localMeta ?? null);

      if (targetSession) {
        const sandboxMeta =
          cached?.sandboxMeta ??
          (targetSession.sandboxId && targetSession.workBranch
            ? {
                sandboxId: targetSession.sandboxId,
                repoFullName: targetSession.repoFullName,
                baseBranch: targetSession.baseBranch || "main",
                workBranch: targetSession.workBranch,
              }
            : null);
        current.hydrateActiveSession({
          session: targetSession,
          sandboxMeta,
          changedFiles: cached?.changedFiles ?? [],
          diffText: cached?.diff ?? "",
          branchChangedFiles: cached?.branchChangedFiles ?? [],
          branchDiffText: cached?.branchDiff ?? "",
          unpushedCommitCount: cached?.unpushedCommitCount ?? 0,
          branchCommitCount: cached?.branchCommitCount ?? 0,
          suggestedCommitMessage: cached?.suggestedCommitMessage ?? "",
          pendingInterrupt: cached?.pendingInterrupt ?? null,
          repoContext: cached?.repoContext ?? null,
          contextStatus: cached?.contextStatus ?? null,
        });
      }
    }

    return { store: storeApi.getState(), targetThreadId };
  }, [queryClient, storeApi]);

  const submitMessage = useCallback(
    async (
      rawText?: string,
      attachments?: SerializedMessageAttachment[]
    ): Promise<boolean> => {
      const { store, targetThreadId } = resolveAlignedActiveTarget();
      const raw = (rawText ?? store.inputText).trim();
      const validAttachments = attachments ?? [];
      if ((!raw && validAttachments.length === 0) || runningRef.current) {
        return false;
      }

      const targetSession = targetThreadId
        ? store.sessions.find((s) => s.id === targetThreadId)
        : null;
      const targetRepoFullName =
        store.threadId === targetThreadId
          ? store.activeRepoFullName
          : (targetSession?.repoFullName ?? null);
      const targetBaseBranch =
        store.threadId === targetThreadId
          ? store.activeBaseBranch
          : (targetSession?.baseBranch ?? null);

      if (!targetThreadId || !targetRepoFullName) {
        store.setNewSessionDialogOpen(true);
        store.setLocalHint("请先选择一个已授权的 GitHub 仓库并新建会话。");
        return false;
      }

      if (
        initControllersRef.current.has(targetThreadId) ||
        store.sessionInitStatus === "initializing" ||
        store.sessionInitStatus === "cloning"
      ) {
        store.setLocalHint(
          "当前会话的 E2B 云端沙箱正在初始化中，请稍候几秒待沙箱就绪后再发送。"
        );
        return false;
      }

      if (store.sessionInitStatus === "error") {
        store.setLocalHint(
          "当前会话沙箱初始化失败，请删除该会话后重新新建会话。"
        );
        return false;
      }

      if (store.activePrState === "merged") {
        store.pushToast({
          kind: "info",
          position: "top-center",
          durationMs: 5000,
          text: store.activePrNumber
            ? `PR #${store.activePrNumber} 已合并，当前会话已完成，禁止继续修改。`
            : "该会话关联的 PR 已合并，当前会话已完成，禁止继续修改。",
        });
        return false;
      }

      if (store.activePrState === "closed") {
        store.setClosedPrDialogOpen(true);
        return false;
      }

      // 仅 clarification / plan_review 中断阻塞主输入栏；publish_pr 允许用户随时继续发消息，右侧变更审阅栏会持续保留 Commit/Push/PR 操作
      if (
        store.pendingInterrupt &&
        (store.pendingInterrupt.kind === "clarification" ||
          store.pendingInterrupt.kind === "plan_review")
      ) {
        const hint =
          store.pendingInterrupt.kind === "clarification"
            ? "Agent 正在等待你回答上方的澄清问题，请先选择选项并提交。"
            : "implement.md 规划文档正在等待审阅，请先确认实施、提出修改意见或暂不实施。";
        store.setLocalHint(hint);
        return false;
      }

      const parsed = parseSlashCommand(raw);
      if (
        parsed.slashCommand &&
        parsed.slashCommand !== "compact" &&
        !parsed.content &&
        validAttachments.length === 0
      ) {
        store.setLocalHint(
          `请在 /${parsed.slashCommand} 后输入具体的任务目标或上传参考需求附件。`
        );
        return false;
      }

      const attachmentIds =
        parsed.slashCommand === "compact"
          ? []
          : validAttachments.map((a) => a.id);
      const fallbackText =
        parsed.slashCommand === "compact"
          ? ""
          : validAttachments.length > 0
            ? parsed.slashCommand === "plan"
              ? "请结合我上传的附件内容，分析当前仓库现状并输出详细的 implement.md 实施方案。"
              : parsed.slashCommand === "subagent"
                ? "请结合我上传的附件内容，拆解并委派子代理完成调研与处理。"
                : "请解析并分析我上传的附件内容。"
            : "";
      const effectiveText = parsed.content || fallbackText;

      clearError();
      store.prepareStreamTurn(
        parsed.slashCommand,
        effectiveText,
        targetThreadId
      );

      void sendMessage(
        {
          text: effectiveText,
          metadata: {
            ...(parsed.slashCommand
              ? { slashCommand: parsed.slashCommand }
              : {}),
            ...(attachmentIds.length > 0
              ? { attachments: validAttachments }
              : {}),
            model: store.activeModel,
          },
        },
        {
          body: {
            requestType: "stream",
            message: effectiveText,
            slashCommand: parsed.slashCommand,
            threadId: targetThreadId,
            model: store.activeModel,
            repoUrl: `https://github.com/${targetRepoFullName}`,
            baseBranch: targetBaseBranch || undefined,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          },
        }
      );

      return true;
    },
    [clearError, resolveAlignedActiveTarget, sendMessage]
  );

  const resumePublishInterrupt = useCallback(
    async (action: PublishResumeAction) => {
      const { store, targetThreadId } = resolveAlignedActiveTarget();
      if (!targetThreadId || runningRef.current) return;
      if (action === "revise" && !store.reviseFeedback.trim()) return;

      const feedback = store.reviseFeedback.trim();
      const currentThreadId = targetThreadId;
      const currentPrTitle = store.prTitle.trim() || undefined;
      const currentModel = store.activeModel;

      clearError();
      store.prepareResumeTurn(action, currentThreadId);

      const displayText =
        action === "revise"
          ? feedback
          : action === "approve_pr"
            ? store.activePrNumber
              ? `已批准 Diff，正在推送新提交并更新 PR #${store.activePrNumber}...`
              : "已批准 Diff，正在推送分支并创建 Pull Request..."
            : "已选择暂不推送（继续保留云端沙箱）...";

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: "agent",
            model: currentModel,
            isResumeAction: action !== "revise",
            resumeAction: action,
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action,
            model: currentModel,
            prTitle: currentPrTitle,
            feedback: action === "revise" ? feedback : undefined,
            displayText,
          },
        }
      );
    },
    [clearError, resolveAlignedActiveTarget, sendMessage]
  );

  const resumePlanReview = useCallback(
    async (action: PlanReviewResumeAction, feedback?: string) => {
      const { store, targetThreadId } = resolveAlignedActiveTarget();
      if (!targetThreadId || runningRef.current) return;
      const trimmedFeedback = feedback?.trim() ?? "";
      if (action === "revise_plan" && !trimmedFeedback) return;

      const currentThreadId = targetThreadId;
      const currentModel = store.activeModel;

      clearError();
      store.prepareResumeTurn(action, currentThreadId);

      const displayText =
        action === "approve_plan"
          ? "已审阅并确认 implement.md，开始按方案实施代码改动..."
          : action === "revise_plan"
            ? trimmedFeedback
            : "已选择仅保留 implement.md 文档，暂不实施代码改动。";

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: action === "revise_plan" ? "plan" : "agent",
            model: currentModel,
            isResumeAction: action !== "revise_plan",
            resumeAction: action,
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action,
            model: currentModel,
            feedback: action === "revise_plan" ? trimmedFeedback : undefined,
            displayText,
          },
        }
      );
    },
    [clearError, resolveAlignedActiveTarget, sendMessage]
  );

  const resumeClarification = useCallback(
    async (answers: ClarificationAnswerItem[], note?: string) => {
      const { store, targetThreadId } = resolveAlignedActiveTarget();
      if (!targetThreadId || runningRef.current) return;
      const currentInterrupt = store.pendingInterrupt;
      if (!currentInterrupt || currentInterrupt.kind !== "clarification") {
        return;
      }

      const currentThreadId = targetThreadId;
      const currentModel = store.activeModel;
      const displayText = formatClarificationUserDisplay(
        currentInterrupt,
        answers,
        note
      );

      clearError();
      store.prepareResumeTurn("answer_clarification", currentThreadId);

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: currentInterrupt.mode,
            model: currentModel,
            resumeAction: "answer_clarification",
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action: "answer_clarification",
            model: currentModel,
            answers,
            note: note?.trim() || undefined,
            displayText,
          },
        }
      );
    },
    [clearError, resolveAlignedActiveTarget, sendMessage]
  );

  const stopGeneration = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = activeBindThreadIdRef.current ?? store.threadId;

    await stop();

    const pendingHandle = threadId
      ? await transport.waitForPendingDispatch(threadId)
      : null;
    // 必须取「当前会话」分片上的 Run，避免切换会话瞬间取消掉别的会话的 Run
    const runIdCandidates: Array<string | null | undefined> = [
      threadId ? store.activeRunIdByThread[threadId] : null,
      pendingHandle?.runId,
      threadId ? transport.getActiveRunId(threadId) : null,
    ];
    const activeRunId =
      runIdCandidates.find((candidate): candidate is string =>
        Boolean(candidate)
      ) ?? null;

    if (threadId) {
      dirtyThreadsRef.current.add(threadId);
      transport.setReconnectRun(threadId, null);
    }

    if (activeRunId) {
      try {
        await cancelAgentRunAction({
          runId: activeRunId,
          threadId: threadId ?? undefined,
        });
      } catch {
        // 忽略网络异常，由服务端兜底清理
      }
    }

    store.handleStopCleanup();
    if (threadId) {
      store.setActiveRunId(threadId, null);
      const stoppedPatch: Partial<SessionItem> = {
        status: "stopped",
        activeRunId: null,
        updatedAt: Date.now(),
      };
      store.patchLocalSession(threadId, stoppedPatch);
      updateQueryCacheSnapshot(threadId, {
        sessionPatch: stoppedPatch,
        // 用池中的真实实例读取消息，避免渲染占位实例导致快照被写成空消息
        messages: [
          ...(chatPoolRef.current.get(threadId)?.chat.messages ?? []),
        ],
      });
    }
    void store.loadSessions();
  }, [stop, storeApi, transport, updateQueryCacheSnapshot]);

  const reopenClosedPr = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = store.threadId;
    if (!threadId || store.reopeningPr) return;

    store.setReopeningPr(true);

    try {
      const result = await reopenClosedPrAction(threadId);
      const latest = storeApi.getState();

      if (!result.ok) {
        if (result.code === "PR_MERGED") {
          dirtyThreadsRef.current.add(threadId);
          latest.setClosedPrDialogOpen(false);
          const mergedPatch: Partial<SessionItem> = {
            status: "pr_merged",
            prState: "merged",
            sandboxId: null,
          };
          latest.patchLocalSession(threadId, mergedPatch);
          if (latest.threadId === threadId) {
            latest.setSandboxMeta(null);
            latest.setActivePrInfo({
              prUrl: result.prUrl ?? latest.activePrUrl,
              prNumber: result.prNumber ?? latest.activePrNumber,
              prState: "merged",
            });
          }
          updateQueryCacheSnapshot(threadId, {
            sessionPatch: mergedPatch,
            sandboxMeta: null,
            prState: "merged",
          });
          latest.pushToast({
            kind: "info",
            position: "top-center",
            durationMs: 6000,
            text:
              result.error ||
              "该 PR 已合并，当前会话已完成并销毁沙箱，禁止继续修改。",
          });
          return;
        }
        throw new Error(result.error || "Reopen PR 失败");
      }

      latest.upsertLocalSession(result.session);
      if (latest.threadId === threadId) {
        latest.setSandboxMeta(result.sandboxMeta);
        latest.setActivePrInfo({
          prUrl: result.prUrl,
          prNumber: result.prNumber,
          prState: "open",
        });
        latest.setClosedPrDialogOpen(false);
        latest.setSessionInitState(
          "ready",
          `PR #${result.prNumber} 已重新打开，E2B 沙箱已就绪，可继续修改该 PR`
        );
      }
      updateQueryCacheSnapshot(threadId, {
        session: result.session,
        sandboxMeta: result.sandboxMeta,
        prState: "open",
      });

      latest.pushToast({
        kind: "success",
        position: "top-center",
        durationMs: 4500,
        text: `PR #${result.prNumber} 已重新打开，已重新分配 E2B 沙箱并检出工作分支。`,
      });
    } catch (err) {
      storeApi.getState().pushToast({
        kind: "error",
        position: "top-center",
        durationMs: 5000,
        text: err instanceof Error ? err.message : "Reopen PR 失败",
      });
    } finally {
      storeApi.getState().setReopeningPr(false);
    }
  }, [storeApi, updateQueryCacheSnapshot]);

  // 避免未使用的 resumeStream lint 警告（重连通过目标 Chat 实例直接调用）
  void resumeStream;

  return {
    activeBindThreadId,
    messages,
    status,
    running,
    error,
    createSession,
    prefetchConversation,
    prepareSessionSwitch,
    isInitializingSession,
    isThreadStreaming,
    shouldBypassServerCache,
    waitForPendingDispatch,
    syncConversationSnapshot,
    activateHomeRoute,
    deleteSession,
    logoutAndReset,
    submitMessage,
    resumePublishInterrupt,
    resumePlanReview,
    resumeClarification,
    reopenClosedPr,
    stopGeneration,
  };
}
