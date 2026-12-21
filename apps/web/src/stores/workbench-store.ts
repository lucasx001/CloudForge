import { createStore } from "zustand/vanilla";
import { getAuthBootstrapAction, logoutAction } from "@/actions/auth";
import { listAuthorizedReposAction } from "@/actions/github";
import { listSessionsAction } from "@/actions/sessions";
import { DEFAULT_MODEL_LABEL } from "@/lib/chat/types";
import { buildFallbackAngularCommitMessage } from "@/lib/workbench/commit-message-format";
import type {
  SessionInitStatus,
  SessionItem,
  SubagentLiveTracePart,
  WorkbenchState,
  WorkbenchStore,
} from "@/stores/types";

function inferInitStatusFromTaskStatus(
  status: string,
  hasSandbox: boolean,
  hasInterrupt: boolean
): SessionInitStatus {
  if (status === "initializing") return "initializing";
  if (status === "cloning") return "cloning";
  if (status === "failed" && !hasSandbox && !hasInterrupt) return "error";
  return "ready";
}

function inferPrStateFromSession(
  session: Pick<SessionItem, "status" | "prNumber" | "prState">
): "open" | "merged" | "closed" | null {
  if (session.prState) return session.prState;
  if (!session.prNumber) return null;
  if (session.status === "pr_merged") return "merged";
  if (session.status === "pr_closed") return "closed";
  return "open";
}

function sortSessionsByUpdatedAt(list: SessionItem[]): SessionItem[] {
  return [...list].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt
  );
}

function nextMonotonicTimestamp(list: SessionItem[], minTimestamp = 0): number {
  let maxExisting = 0;
  for (const item of list) {
    if (item.updatedAt > maxExisting) {
      maxExisting = item.updatedAt;
    }
  }
  return Math.max(Date.now(), minTimestamp, maxExisting + 1);
}

// 尚未落库到服务端的本地乐观会话状态白名单（服务端列表里没有该 id 时仍需保留展示）
const PENDING_LOCAL_SESSION_STATUSES = new Set<string>([
  "initializing",
  "cloning",
  "running",
]);

/** 浅比较两个会话对象的内容是否完全一致（用于避免流式期间无意义的数组重排与新引用） */
function isSameSessionShallow(a: SessionItem, b: SessionItem): boolean {
  const keys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const aValue = (a as unknown as Record<string, unknown>)[key];
    const bValue = (b as unknown as Record<string, unknown>)[key];
    if (!Object.is(aValue, bValue)) return false;
  }
  return true;
}

/** 清空指定会话分片上的活跃 Run ID；内容未变化时返回原对象，避免无意义的重渲染 */
function clearActiveRunIdForThread(
  map: Record<string, string | null>,
  threadId: string | null
): Record<string, string | null> {
  if (!threadId) return map;
  if (!map[threadId]) return map;
  return { ...map, [threadId]: null };
}

function mergeServerSessions(
  localSessions: SessionItem[],
  serverSessions: SessionItem[]
): SessionItem[] {
  const serverIds = new Set(serverSessions.map((s) => s.id));
  const maxServerUpdatedAt = serverSessions.reduce(
    (max, item) => (item.updatedAt > max ? item.updatedAt : max),
    0
  );
  // 本地尚在创建中 / 首次发消息（running）且未落库的会话始终置顶：
  // 既避免客户端时钟落后于服务端时钟导致新建会话被挤下去，
  // 也避免新会话首发消息后 status 变为 running 时被服务端列表剔除（侧边栏闪现消失再出现）。
  const pendingLocal = localSessions
    .filter(
      (s) =>
        !serverIds.has(s.id) && PENDING_LOCAL_SESSION_STATUSES.has(s.status)
    )
    .map((s) =>
      s.updatedAt <= maxServerUpdatedAt
        ? { ...s, updatedAt: maxServerUpdatedAt + 1 }
        : s
    );
  return sortSessionsByUpdatedAt([...pendingLocal, ...serverSessions]);
}

const defaultWorkbenchState: WorkbenchState = {
  // 1. Auth & GitHub App
  authState: null,
  authLoaded: false,
  authNotice: null,
  toasts: [],
  showSetupGuide: false,
  authorizedRepos: [],
  loadingRepos: false,

  // 2. Sessions & Shell UI
  sessions: [],
  loadingSessions: false,
  deletingSessionIds: {},
  deleteConfirmSessionId: null,
  newSessionDialogOpen: false,
  rightPanelTabByThread: {},
  sidebarOpen: false,
  desktopSidebarCollapsed: false,
  previewPlanDocByThread: {},
  inspectedSubagentIdByThread: {},
  subagentsByThread: {},
  liveSubagentTracesByThread: {},
  repoContextByThread: {},
  contextStatusByThread: {},

  // 3. Composer & Active Session Config
  activeRepoFullName: null,
  activeBaseBranch: null,
  activeModel: DEFAULT_MODEL_LABEL,
  inputText: "",
  localHint: null,
  copiedKey: null,

  // 4. Active Session & Streaming Telemetry
  threadId: null,
  activeRunIdByThread: {},
  authMode: null,
  sandboxMeta: null,
  activePrUrl: null,
  activePrNumber: null,
  activePrState: null,
  closedPrDialogOpen: false,
  reopeningPr: false,
  sessionInitStatus: "idle",
  sessionInitMessage: "",
  lastRequestType: "stream",
  lastResumeAction: null,
  hadInterruptInTurn: false,

  // 5. HITL Interrupts & Dual-Scope Diff
  changedFiles: [],
  diffText: "",
  branchChangedFiles: [],
  branchDiffText: "",
  unpushedCommitCount: 0,
  branchCommitCount: 0,
  suggestedCommitMessage: "",
  pendingInterrupt: null,
  prTitle: "",
  prTitleDirty: false,
  reviseFeedback: "",
};

export function createWorkbenchStore(
  initState: Partial<WorkbenchState> = {}
) {
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();

  return createStore<WorkbenchStore>()((set, get) => ({
    ...defaultWorkbenchState,
    ...initState,

    // --- Auth & GitHub async actions (Next.js Server Actions) ---
    loadAuthorizedRepos: async () => {
      set({ loadingRepos: true });
      try {
        const result = await listAuthorizedReposAction();
        if (!result.ok) return [];
        set({ authorizedRepos: result.repositories });
        return result.repositories;
      } catch {
        return [];
      } finally {
        set({ loadingRepos: false });
      }
    },

    loadSessions: async () => {
      set({ loadingSessions: true });
      try {
        const serverSessions = await listSessionsAction();
        set((state) => ({
          sessions: mergeServerSessions(state.sessions, serverSessions),
        }));
        return serverSessions;
      } catch {
        return [];
      } finally {
        set({ loadingSessions: false });
      }
    },

    loadAuthState: async (opts) => {
      set({ loadingRepos: true, loadingSessions: true });
      try {
        const { authState, sessions: serverSessions, repositories } =
          await getAuthBootstrapAction();

        set((state) => {
          if (!authState.user) {
            return {
              authState,
              authLoaded: true,
              authorizedRepos: [],
              sessions: [],
            };
          }

          return {
            authState,
            authLoaded: true,
            authorizedRepos: repositories,
            sessions: mergeServerSessions(state.sessions, serverSessions),
          };
        });

        if (
          authState.user &&
          opts?.autoOpenNewSession &&
          repositories.length > 0 &&
          !get().threadId
        ) {
          set({ newSessionDialogOpen: true });
        }
      } catch {
        set({ authLoaded: true });
      } finally {
        set({ loadingRepos: false, loadingSessions: false });
      }
    },

    logout: async () => {
      await logoutAction();
      set({
        authNotice: null,
        authorizedRepos: [],
        sessions: [],
        threadId: null,
        activeRunIdByThread: {},
        activeRepoFullName: null,
        activeBaseBranch: null,
        sandboxMeta: null,
        activePrUrl: null,
        activePrNumber: null,
        activePrState: null,
        closedPrDialogOpen: false,
        deleteConfirmSessionId: null,
        reopeningPr: false,
        sessionInitStatus: "idle",
        sessionInitMessage: "",
        changedFiles: [],
        diffText: "",
        branchChangedFiles: [],
        branchDiffText: "",
        unpushedCommitCount: 0,
        branchCommitCount: 0,
        suggestedCommitMessage: "",
        pendingInterrupt: null,
        rightPanelTabByThread: {},
        previewPlanDocByThread: {},
        inspectedSubagentIdByThread: {},
        subagentsByThread: {},
        liveSubagentTracesByThread: {},
        repoContextByThread: {},
        contextStatusByThread: {},
      });
      await get().loadAuthState();
    },

    setAuthNotice: (authNotice) => set({ authNotice }),

    pushToast: ({ kind, text, position = "bottom-right", durationMs = 3600 }) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      set((state) => ({
        toasts: [...state.toasts.slice(-3), { id, kind, text, position }],
      }));
      if (durationMs > 0) {
        const timer = setTimeout(() => {
          toastTimers.delete(id);
          get().dismissToast(id);
        }, durationMs);
        toastTimers.set(id, timer);
      }
      return id;
    },

    dismissToast: (id) => {
      const timer = toastTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        toastTimers.delete(id);
      }
      set((state) => ({
        toasts: state.toasts.filter((t) => t.id !== id),
      }));
    },

    toggleSetupGuide: () =>
      set((state) => ({ showSetupGuide: !state.showSetupGuide })),

    // --- Shell & Dialog controls ---
    setNewSessionDialogOpen: (newSessionDialogOpen) =>
      set({ newSessionDialogOpen }),
    setDeleteConfirmSessionId: (deleteConfirmSessionId) =>
      set({ deleteConfirmSessionId }),
    setClosedPrDialogOpen: (closedPrDialogOpen) => set({ closedPrDialogOpen }),
    setReopeningPr: (reopeningPr) => set({ reopeningPr }),
    setActivePrInfo: ({ prUrl, prNumber, prState }) =>
      set({
        activePrUrl: prUrl,
        activePrNumber: prNumber,
        activePrState: prState,
      }),
    setRightPanelTab: (tab, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        if (state.rightPanelTabByThread[targetId] === tab) {
          return state;
        }
        return {
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [targetId]: tab,
          },
        };
      }),
    toggleRightPanelTab: (tab, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const currentTab = state.rightPanelTabByThread[targetId] ?? null;
        const nextTab = currentTab === tab ? null : tab;
        return {
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [targetId]: nextTab,
          },
        };
      }),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setDesktopSidebarCollapsed: (desktopSidebarCollapsed) =>
      set({ desktopSidebarCollapsed }),
    openPlanDocPreview: (doc, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        return {
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [targetId]: "plan",
          },
          previewPlanDocByThread: {
            ...state.previewPlanDocByThread,
            [targetId]: doc,
          },
        };
      }),
    closePlanDocPreview: (threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const nextPlan = { ...state.previewPlanDocByThread };
        delete nextPlan[targetId];
        const nextTabMap =
          state.rightPanelTabByThread[targetId] === "plan"
            ? {
                ...state.rightPanelTabByThread,
                [targetId]: null,
              }
            : state.rightPanelTabByThread;
        return {
          previewPlanDocByThread: nextPlan,
          rightPanelTabByThread: nextTabMap,
        };
      }),
    upsertSubagentCard: (threadId, card) =>
      set((state) => {
        if (!threadId) return state;
        const prevMap = state.subagentsByThread[threadId] ?? {};
        return {
          subagentsByThread: {
            ...state.subagentsByThread,
            [threadId]: {
              ...prevMap,
              [card.subagentId]: card,
            },
          },
        };
      }),
    syncSubagentCardsFromCards: (threadId, cards) =>
      set((state) => {
        if (!threadId || cards.length === 0) return state;
        const prevMap = state.subagentsByThread[threadId] ?? {};
        const nextMap = { ...prevMap };
        for (const card of cards) {
          nextMap[card.subagentId] = card;
        }
        return {
          subagentsByThread: {
            ...state.subagentsByThread,
            [threadId]: nextMap,
          },
        };
      }),
    openSubagentInspector: (subagentId, card, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId || !subagentId) return state;
        const prevSubMap = state.subagentsByThread[targetId] ?? {};
        const nextSubagentsByThread = card
          ? {
              ...state.subagentsByThread,
              [targetId]: {
                ...prevSubMap,
                [card.subagentId]: card,
              },
            }
          : state.subagentsByThread;
        return {
          subagentsByThread: nextSubagentsByThread,
          inspectedSubagentIdByThread: {
            ...state.inspectedSubagentIdByThread,
            [targetId]: subagentId,
          },
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [targetId]: "subagent",
          },
        };
      }),
    closeSubagentInspector: (threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const nextInspected = { ...state.inspectedSubagentIdByThread };
        delete nextInspected[targetId];
        const nextTabMap =
          state.rightPanelTabByThread[targetId] === "subagent"
            ? { ...state.rightPanelTabByThread, [targetId]: null }
            : state.rightPanelTabByThread;
        return {
          inspectedSubagentIdByThread: nextInspected,
          rightPanelTabByThread: nextTabMap,
        };
      }),
    appendSubagentTraceEvent: (threadId, payload) =>
      set((state) => {
        if (!threadId || !payload.subagentId) return state;
        const threadTraces = state.liveSubagentTracesByThread[threadId] ?? {};
        const prevTrace = threadTraces[payload.subagentId] ?? {
          parts: [],
          updatedAt: 0,
        };
        const parts: SubagentLiveTracePart[] = [...prevTrace.parts];
        const ev = payload.event;

        if (ev.kind === "reasoning_delta") {
          const last = parts[parts.length - 1];
          if (last && last.kind === "reasoning") {
            parts[parts.length - 1] = {
              kind: "reasoning",
              text: last.text + ev.delta,
            };
          } else {
            parts.push({ kind: "reasoning", text: ev.delta });
          }
        } else if (ev.kind === "text_delta") {
          const last = parts[parts.length - 1];
          if (last && last.kind === "text") {
            parts[parts.length - 1] = {
              kind: "text",
              text: last.text + ev.delta,
            };
          } else {
            parts.push({ kind: "text", text: ev.delta });
          }
        } else if (ev.kind === "tool_start") {
          parts.push({
            kind: "tool",
            callId: ev.callId,
            name: ev.name,
            args: ev.args,
            step: ev.step,
            status: "running",
          });
        } else if (ev.kind === "tool_end") {
          const idx = parts.findIndex(
            (p) => p.kind === "tool" && p.callId === ev.callId
          );
          if (idx >= 0) {
            const existing = parts[idx];
            if (existing && existing.kind === "tool") {
              parts[idx] = {
                ...existing,
                status: ev.isError ? "error" : "completed",
                output: ev.output,
                durationMs: ev.durationMs,
              };
            }
          } else {
            parts.push({
              kind: "tool",
              callId: ev.callId,
              name: ev.name,
              args: {},
              step: 0,
              status: ev.isError ? "error" : "completed",
              output: ev.output,
              durationMs: ev.durationMs,
            });
          }
        }

        return {
          liveSubagentTracesByThread: {
            ...state.liveSubagentTracesByThread,
            [threadId]: {
              ...threadTraces,
              [payload.subagentId]: {
                parts,
                updatedAt: Date.now(),
              },
            },
          },
        };
      }),
    clearLiveSubagentTraces: (threadId) =>
      set((state) => {
        if (!threadId || !state.liveSubagentTracesByThread[threadId]) {
          return state;
        }
        const next = { ...state.liveSubagentTracesByThread };
        delete next[threadId];
        return { liveSubagentTracesByThread: next };
      }),
    setRepoContext: (threadId, summary) =>
      set((state) => {
        if (!threadId) return state;
        if (state.repoContextByThread[threadId] === summary) return state;
        return {
          repoContextByThread: {
            ...state.repoContextByThread,
            [threadId]: summary,
          },
        };
      }),
    setContextStatus: (threadId, status) =>
      set((state) => {
        if (!threadId) return state;
        const prev = state.contextStatusByThread[threadId];
        if (
          prev &&
          status &&
          prev.contextTokens === status.contextTokens &&
          prev.contextWindow === status.contextWindow &&
          prev.compactionCount === status.compactionCount &&
          prev.source === status.source
        ) {
          return state;
        }
        return {
          contextStatusByThread: {
            ...state.contextStatusByThread,
            [threadId]: status,
          },
        };
      }),
    setDeletingSession: (id, deleting) =>
      set((state) => {
        const next = { ...state.deletingSessionIds };
        if (deleting) {
          next[id] = true;
        } else {
          delete next[id];
        }
        return { deletingSessionIds: next };
      }),

    // --- Session list & active session mutations ---
    upsertLocalSession: (session) =>
      set((state) => {
        const existing = state.sessions.find((s) => s.id === session.id);
        // 内容完全一致时返回原 state，避免流式/轮询期间不断换 sessions 引用触发整树重渲染
        if (existing && isSameSessionShallow(existing, session)) {
          return state;
        }
        const filtered = state.sessions.filter((s) => s.id !== session.id);
        return {
          sessions: sortSessionsByUpdatedAt([session, ...filtered]),
        };
      }),

    patchLocalSession: (id, patch) =>
      set((state) => {
        let changed = false;
        const nextSessions = state.sessions.map((s) => {
          if (s.id !== id) return s;
          const merged = { ...s, ...patch };
          if (isSameSessionShallow(s, merged)) return s;
          changed = true;
          return merged;
        });
        // patch 后会话内容全部一致时返回原 state，保持 sessions 引用稳定（侧边栏/整树不重渲染）
        if (!changed) return state;
        return { sessions: sortSessionsByUpdatedAt(nextSessions) };
      }),

    removeLocalSession: (id) =>
      set((state) => {
        const nextTabMap = { ...state.rightPanelTabByThread };
        delete nextTabMap[id];
        const nextPlanMap = { ...state.previewPlanDocByThread };
        delete nextPlanMap[id];
        const nextInspectedMap = { ...state.inspectedSubagentIdByThread };
        delete nextInspectedMap[id];
        const nextSubagentsMap = { ...state.subagentsByThread };
        delete nextSubagentsMap[id];
        const nextTracesMap = { ...state.liveSubagentTracesByThread };
        delete nextTracesMap[id];
        const nextRepoContextMap = { ...state.repoContextByThread };
        delete nextRepoContextMap[id];
        const nextContextStatusMap = { ...state.contextStatusByThread };
        delete nextContextStatusMap[id];
        return {
          sessions: state.sessions.filter((s) => s.id !== id),
          deleteConfirmSessionId:
            state.deleteConfirmSessionId === id
              ? null
              : state.deleteConfirmSessionId,
          rightPanelTabByThread: nextTabMap,
          previewPlanDocByThread: nextPlanMap,
          inspectedSubagentIdByThread: nextInspectedMap,
          subagentsByThread: nextSubagentsMap,
          liveSubagentTracesByThread: nextTracesMap,
          repoContextByThread: nextRepoContextMap,
          contextStatusByThread: nextContextStatusMap,
        };
      }),

    activateNewSession: (session, message) =>
      set((state) => {
        const filtered = state.sessions.filter((s) => s.id !== session.id);
        const topUpdatedAt = nextMonotonicTimestamp(filtered, session.updatedAt);
        const pinnedSession: SessionItem = {
          ...session,
          createdAt: Math.max(session.createdAt, topUpdatedAt),
          updatedAt: topUpdatedAt,
        };
        return {
          sessions: sortSessionsByUpdatedAt([pinnedSession, ...filtered]),
          threadId: session.id,
          // 新会话从零开始，仅清空该会话自身的 Run 分片
          activeRunIdByThread: {
            ...state.activeRunIdByThread,
            [session.id]: null,
          },
          activeRepoFullName: session.repoFullName,
          activeBaseBranch: session.baseBranch,
          authMode: "github_app",
          sandboxMeta: null,
          activePrUrl: null,
          activePrNumber: null,
          activePrState: null,
          closedPrDialogOpen: false,
          reopeningPr: false,
          sessionInitStatus: "initializing",
          sessionInitMessage: message,
          lastRequestType: "stream",
          lastResumeAction: null,
          hadInterruptInTurn: false,
          changedFiles: [],
          diffText: "",
          branchChangedFiles: [],
          branchDiffText: "",
          unpushedCommitCount: 0,
          branchCommitCount: 0,
          suggestedCommitMessage: "",
          pendingInterrupt: null,
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [session.id]: null,
          },
          localHint: null,
          inputText: "",
          prTitle: "",
          prTitleDirty: false,
          reviseFeedback: "",
          sidebarOpen: false,
        };
      }),

    hydrateActiveSession: ({
      session,
      sandboxMeta,
      changedFiles,
      diffText,
      branchChangedFiles: incomingBranchFiles,
      branchDiffText: incomingBranchDiff,
      unpushedCommitCount: incomingUnpushedCount,
      branchCommitCount: incomingBranchCommitCount,
      suggestedCommitMessage: incomingSuggestedCommitMsg,
      pendingInterrupt,
      repoContext: incomingRepoContext,
      contextStatus: incomingContextStatus,
    }) => {
      const prState = inferPrStateFromSession(session);
      const isPrMerged = prState === "merged";
      const isPrClosed = prState === "closed";
      const hasEffectiveInterrupt =
        Boolean(pendingInterrupt) && !isPrMerged && !isPrClosed;
      const initStatus = inferInitStatusFromTaskStatus(
        session.status,
        Boolean(sandboxMeta || session.sandboxId),
        hasEffectiveInterrupt
      );
      const isPublishInterrupt =
        !isPrMerged && !isPrClosed && pendingInterrupt?.kind === "publish_pr";

      const branchChangedFiles =
        incomingBranchFiles && incomingBranchFiles.length > 0
          ? incomingBranchFiles
          : incomingBranchDiff?.trim()
            ? (incomingBranchFiles ?? [])
            : changedFiles;
      const branchDiffText =
        incomingBranchDiff !== undefined && incomingBranchDiff.trim()
          ? incomingBranchDiff
          : branchChangedFiles.length > 0 && !incomingBranchDiff
            ? diffText
            : (incomingBranchDiff ?? diffText);
      const unpushedCommitCount = Math.max(0, incomingUnpushedCount ?? 0);
      const branchCommitCount = Math.max(0, incomingBranchCommitCount ?? 0);
      const suggestedCommitMessage =
        (isPublishInterrupt && pendingInterrupt?.kind === "publish_pr"
          ? pendingInterrupt.suggestedCommitMessage?.trim()
          : "") ||
        incomingSuggestedCommitMsg?.trim() ||
        "";

      const hasLocalDiff =
        changedFiles.length > 0 || Boolean(diffText.trim());
      const hasBranchDiff =
        branchChangedFiles.length > 0 || Boolean(branchDiffText.trim());
      const hasAnyChanges =
        isPublishInterrupt ||
        hasLocalDiff ||
        hasBranchDiff ||
        unpushedCommitCount > 0;

      const initMessage =
        initStatus === "initializing" || initStatus === "cloning"
          ? `正在为 ${session.repoFullName} 初始化 E2B 云端沙箱...`
          : initStatus === "error"
            ? `${session.repoFullName} 沙箱初始化失败，请删除后重新创建会话`
            : "";

      const defaultPublishTitle = hasAnyChanges
        ? suggestedCommitMessage ||
          buildFallbackAngularCommitMessage({
            changedFiles:
              hasLocalDiff
                ? changedFiles
                : branchChangedFiles,
            summary:
              isPublishInterrupt && pendingInterrupt?.kind === "publish_pr"
                ? pendingInterrupt.summary
                : undefined,
            turnInput: session.taskPrompt,
            existingPrNumber:
              (isPublishInterrupt && pendingInterrupt?.kind === "publish_pr"
                ? pendingInterrupt.existingPrNumber
                : undefined) ??
              session.prNumber ??
              undefined,
          })
        : "";

      set((state) => {
        const isSameThread = state.threadId === session.id;
        const wasSamePublishInterrupt =
          isSameThread &&
          isPublishInterrupt &&
          state.pendingInterrupt?.kind === "publish_pr";

        const nextPrTitle = hasAnyChanges
          ? isSameThread && (state.prTitleDirty || Boolean(state.prTitle.trim()))
            ? state.prTitle
            : defaultPublishTitle
          : "";
        const nextPrTitleDirty = isSameThread ? state.prTitleDirty : false;
        const nextReviseFeedback = wasSamePublishInterrupt
          ? state.reviseFeedback
          : "";

        const existingTab = state.rightPanelTabByThread[session.id];
        const nextTab =
          isPublishInterrupt && !wasSamePublishInterrupt
            ? "diff"
            : existingTab !== undefined
              ? existingTab
              : hasAnyChanges
                ? "diff"
                : null;
        const nextTabMap =
          existingTab === nextTab
            ? state.rightPanelTabByThread
            : {
                ...state.rightPanelTabByThread,
                [session.id]: nextTab,
              };

        return {
          threadId: session.id,
          // 服务端 session.activeRunId（SessionItem 字段）写入该会话自己的 Run 分片
          activeRunIdByThread: {
            ...state.activeRunIdByThread,
            [session.id]: session.activeRunId ?? null,
          },
          activeRepoFullName: session.repoFullName,
          activeBaseBranch: session.baseBranch,
          authMode: "github_app",
          sandboxMeta: isPrMerged || isPrClosed ? null : sandboxMeta,
          activePrUrl: session.prUrl ?? null,
          activePrNumber: session.prNumber ?? null,
          activePrState: prState,
          closedPrDialogOpen: isPrClosed,
          reopeningPr: false,
          sessionInitStatus: initStatus,
          sessionInitMessage: initMessage,
          hadInterruptInTurn:
            Boolean(pendingInterrupt) && !isPrMerged && !isPrClosed,
          changedFiles,
          diffText,
          branchChangedFiles,
          branchDiffText,
          unpushedCommitCount,
          branchCommitCount,
          suggestedCommitMessage,
          pendingInterrupt: isPrMerged || isPrClosed ? null : pendingInterrupt,
          rightPanelTabByThread: nextTabMap,
          ...(incomingRepoContext !== undefined
            ? {
                repoContextByThread: {
                  ...state.repoContextByThread,
                  [session.id]: incomingRepoContext,
                },
              }
            : {}),
          ...(incomingContextStatus !== undefined
            ? {
                contextStatusByThread: {
                  ...state.contextStatusByThread,
                  [session.id]: incomingContextStatus,
                },
              }
            : {}),
          localHint: null,
          prTitle: nextPrTitle,
          prTitleDirty: nextPrTitleDirty,
          reviseFeedback: nextReviseFeedback,
          sidebarOpen: false,
        };
      });
    },

    setSessionInitState: (sessionInitStatus, sessionInitMessage) =>
      set({
        sessionInitStatus,
        sessionInitMessage,
      }),

    clearActiveSession: () =>
      set((state) => ({
        threadId: null,
        // 仅清空刚离开的会话分片上的活跃 Run，后台其它会话不受影响
        activeRunIdByThread: clearActiveRunIdForThread(
          state.activeRunIdByThread,
          state.threadId
        ),
        activeRepoFullName: null,
        activeBaseBranch: null,
        authMode: null,
        sandboxMeta: null,
        activePrUrl: null,
        activePrNumber: null,
        activePrState: null,
        closedPrDialogOpen: false,
        deleteConfirmSessionId: null,
        reopeningPr: false,
        sessionInitStatus: "idle",
        sessionInitMessage: "",
        lastRequestType: "stream",
        lastResumeAction: null,
        hadInterruptInTurn: false,
        changedFiles: [],
        diffText: "",
        branchChangedFiles: [],
        branchDiffText: "",
        unpushedCommitCount: 0,
        branchCommitCount: 0,
        suggestedCommitMessage: "",
        pendingInterrupt: null,
        localHint: null,
        inputText: "",
        prTitle: "",
        prTitleDirty: false,
        reviseFeedback: "",
      })),

    // --- Composer actions ---
    setInputText: (inputText) => set({ inputText }),
    setActiveModel: (activeModel) => set({ activeModel }),
    setLocalHint: (localHint) => set({ localHint }),

    markCopied: (key, durationMs = 1800) => {
      if (copyTimer !== null) {
        clearTimeout(copyTimer);
      }
      set({ copiedKey: key });
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (get().copiedKey === key) {
          set({ copiedKey: null });
        }
      }, durationMs);
    },

    // --- Streaming lifecycle ---
    prepareStreamTurn: (slashCommand, content, targetThreadId) =>
      set((state) => {
        const activeId = targetThreadId ?? state.threadId;
        const displayPrompt =
          slashCommand === "plan"
            ? `/plan ${content}`
            : slashCommand === "subagent"
              ? `/subagent ${content}`
              : slashCommand === "compact"
                ? content
                  ? `/compact ${content}`
                  : "/compact"
                : content;
        const nextUpdatedAt = activeId
          ? nextMonotonicTimestamp(
              state.sessions.filter((s) => s.id !== activeId)
            )
          : Date.now();
        const nextSessions = activeId
          ? sortSessionsByUpdatedAt(
              state.sessions.map((s) =>
                s.id === activeId
                  ? {
                      ...s,
                      taskPrompt:
                        !s.taskPrompt || s.taskPrompt === "新会话"
                          ? displayPrompt.slice(0, 120)
                          : s.taskPrompt,
                      status: "running",
                      updatedAt: nextUpdatedAt,
                    }
                  : s
              )
            )
          : state.sessions;

        return {
          sessions: nextSessions,
          localHint: null,
          inputText: "",
          pendingInterrupt:
            state.pendingInterrupt?.kind === "publish_pr"
              ? null
              : state.pendingInterrupt,
          lastRequestType: "stream",
          lastResumeAction: null,
          hadInterruptInTurn: false,
        };
      }),

    prepareResumeTurn: (action, targetThreadId) =>
      set((state) => {
        const activeId = targetThreadId ?? state.threadId;
        const nextUpdatedAt = activeId
          ? nextMonotonicTimestamp(
              state.sessions.filter((s) => s.id !== activeId)
            )
          : Date.now();
        const nextSessions =
          activeId && action !== "finish" && action !== "cancel_plan"
            ? sortSessionsByUpdatedAt(
                state.sessions.map((s) =>
                  s.id === activeId
                    ? {
                        ...s,
                        status: "running",
                        updatedAt: nextUpdatedAt,
                      }
                    : s
                )
              )
            : state.sessions;

        return {
          sessions: nextSessions,
          localHint: null,
          pendingInterrupt: null,
          reviseFeedback: action === "revise" ? "" : state.reviseFeedback,
          lastRequestType: "resume",
          lastResumeAction: action,
          hadInterruptInTurn: false,
        };
      }),

    applyMeta: ({ threadId, model, authMode }) =>
      set((state) => {
        if (state.threadId && threadId && state.threadId !== threadId) {
          return state;
        }
        return { threadId, activeModel: model, authMode };
      }),

    setSandboxMeta: (sandboxMeta) => set({ sandboxMeta }),
    // 按 thread 分片写入活跃 Run：切换会话瞬间不会误取消其它会话的 Run
    setActiveRunId: (threadId, runId) =>
      set((state) => {
        if (!threadId) return state;
        if ((state.activeRunIdByThread[threadId] ?? null) === runId) {
          return state;
        }
        return {
          activeRunIdByThread: {
            ...state.activeRunIdByThread,
            [threadId]: runId,
          },
        };
      }),

    applyDiff: ({
      changedFiles,
      diffText,
      branchChangedFiles,
      branchDiffText,
      unpushedCommitCount,
      branchCommitCount,
      suggestedCommitMessage,
      autoOpenPanel = true,
      clearPublishInterrupt = false,
    }) =>
      set((state) => {
        const nextBranchFiles =
          branchChangedFiles !== undefined
            ? branchChangedFiles
            : state.branchChangedFiles;
        const nextBranchDiff =
          branchDiffText !== undefined ? branchDiffText : state.branchDiffText;
        const nextUnpushedCount =
          unpushedCommitCount !== undefined
            ? Math.max(0, unpushedCommitCount)
            : state.unpushedCommitCount;
        const nextBranchCommitCount =
          branchCommitCount !== undefined
            ? Math.max(0, branchCommitCount)
            : state.branchCommitCount;
        const nextSuggestedMsg =
          suggestedCommitMessage !== undefined
            ? suggestedCommitMessage
            : state.suggestedCommitMessage;

        const hasLocal = changedFiles.length > 0 || Boolean(diffText.trim());
        const hasBranch =
          nextBranchFiles.length > 0 || Boolean(nextBranchDiff.trim());
        const hasAny = hasLocal || hasBranch || nextUnpushedCount > 0;

        const nextPrTitle =
          !state.prTitleDirty && nextSuggestedMsg.trim()
            ? nextSuggestedMsg.trim()
            : hasAny
              ? state.prTitle ||
                buildFallbackAngularCommitMessage({
                  changedFiles: hasLocal ? changedFiles : nextBranchFiles,
                  existingPrNumber: state.activePrNumber ?? undefined,
                })
              : "";

        const nextPendingInterrupt =
          clearPublishInterrupt &&
          state.pendingInterrupt?.kind === "publish_pr"
            ? null
            : state.pendingInterrupt;

        if (!state.threadId) {
          return {
            changedFiles,
            diffText,
            branchChangedFiles: nextBranchFiles,
            branchDiffText: nextBranchDiff,
            unpushedCommitCount: nextUnpushedCount,
            branchCommitCount: nextBranchCommitCount,
            suggestedCommitMessage: nextSuggestedMsg,
            prTitle: nextPrTitle,
            pendingInterrupt: nextPendingInterrupt,
          };
        }

        const currentTab = state.rightPanelTabByThread[state.threadId] ?? null;
        const nextTab = hasAny
          ? autoOpenPanel
            ? "diff"
            : currentTab
          : currentTab === "diff"
            ? null
            : currentTab;

        return {
          changedFiles,
          diffText,
          branchChangedFiles: nextBranchFiles,
          branchDiffText: nextBranchDiff,
          unpushedCommitCount: nextUnpushedCount,
          branchCommitCount: nextBranchCommitCount,
          suggestedCommitMessage: nextSuggestedMsg,
          prTitle: nextPrTitle,
          pendingInterrupt: nextPendingInterrupt,
          ...(nextTab !== currentTab
            ? {
                rightPanelTabByThread: {
                  ...state.rightPanelTabByThread,
                  [state.threadId]: nextTab,
                },
              }
            : {}),
        };
      }),

    applyInterrupt: (payload) => {
      const nextSessionStatus =
        payload.kind === "clarification"
          ? "awaiting_clarification"
          : payload.kind === "plan_review"
            ? "awaiting_plan_review"
            : "awaiting_approval";

      const patchActiveSessionStatus = (state: WorkbenchState) =>
        state.threadId
          ? state.sessions.map((s) =>
              s.id === state.threadId
                ? {
                    ...s,
                    status: nextSessionStatus,
                    activeRunId: null,
                    updatedAt: Date.now(),
                  }
                : s
            )
          : state.sessions;

      if (payload.kind === "clarification" || payload.kind === "plan_review") {
        set((state) => ({
          sessions: patchActiveSessionStatus(state),
          activeRunIdByThread: clearActiveRunIdForThread(
            state.activeRunIdByThread,
            state.threadId
          ),
          hadInterruptInTurn: true,
          pendingInterrupt: payload,
        }));
        return;
      }

      const suggestedCommitTitle =
        payload.suggestedCommitMessage?.trim() ||
        buildFallbackAngularCommitMessage({
          changedFiles: payload.changedFiles ?? [],
          summary: payload.summary,
          existingPrNumber: payload.existingPrNumber,
        });

      set((state) => {
        const nextChangedFiles = payload.changedFiles ?? [];
        const nextDiff = payload.diff ?? "";
        const nextBranchFiles =
          payload.branchChangedFiles !== undefined
            ? payload.branchChangedFiles
            : state.branchChangedFiles.length > 0
              ? state.branchChangedFiles
              : nextChangedFiles;
        const nextBranchDiff =
          payload.branchDiff !== undefined
            ? payload.branchDiff
            : state.branchDiffText || nextDiff;
        const nextUnpushedCount =
          payload.unpushedCommitCount !== undefined
            ? Math.max(0, payload.unpushedCommitCount)
            : state.unpushedCommitCount;
        const nextBranchCommitCount =
          payload.branchCommitCount !== undefined
            ? Math.max(0, payload.branchCommitCount)
            : state.branchCommitCount;

        return {
          sessions: patchActiveSessionStatus(state),
          activeRunIdByThread: clearActiveRunIdForThread(
            state.activeRunIdByThread,
            state.threadId
          ),
          hadInterruptInTurn: true,
          pendingInterrupt: payload,
          changedFiles: nextChangedFiles,
          diffText: nextDiff,
          branchChangedFiles: nextBranchFiles,
          branchDiffText: nextBranchDiff,
          unpushedCommitCount: nextUnpushedCount,
          branchCommitCount: nextBranchCommitCount,
          suggestedCommitMessage: suggestedCommitTitle,
          prTitle: state.prTitleDirty ? state.prTitle : suggestedCommitTitle,
          prTitleDirty: state.prTitleDirty,
          ...(state.threadId
            ? {
                rightPanelTabByThread: {
                  ...state.rightPanelTabByThread,
                  [state.threadId]: "diff",
                },
              }
            : {}),
          ...(payload.existingPrNumber
            ? {
                activePrNumber: payload.existingPrNumber,
                activePrUrl: payload.existingPrUrl ?? state.activePrUrl,
                activePrState: "open",
              }
            : {}),
        };
      });
    },

    finishTurn: ({ isAbort, isError }) => {
      const { hadInterruptInTurn, lastRequestType, lastResumeAction } = get();

      // 只清空「当前会话」分片上的活跃 Run，避免影响其它仍在后台运行的会话
      if (isAbort || isError || hadInterruptInTurn) {
        set((state) => ({
          activeRunIdByThread: clearActiveRunIdForThread(
            state.activeRunIdByThread,
            state.threadId
          ),
        }));
        return;
      }

      if (lastRequestType === "resume" && lastResumeAction === "approve_pr") {
        set((state) => ({
          activeRunIdByThread: clearActiveRunIdForThread(
            state.activeRunIdByThread,
            state.threadId
          ),
          pendingInterrupt: null,
          changedFiles: [],
          diffText: "",
          unpushedCommitCount: 0,
          prTitle: "",
          prTitleDirty: false,
        }));
        return;
      }

      set((state) => ({
        activeRunIdByThread: clearActiveRunIdForThread(
          state.activeRunIdByThread,
          state.threadId
        ),
        pendingInterrupt: null,
      }));
    },

    handleStopCleanup: () =>
      set((state) => ({
        activeRunIdByThread: clearActiveRunIdForThread(
          state.activeRunIdByThread,
          state.threadId
        ),
      })),

    // --- HITL form inputs ---
    setPrTitle: (prTitle) => set({ prTitle, prTitleDirty: true }),
    setReviseFeedback: (reviseFeedback) => set({ reviseFeedback }),
  }));
}

export type WorkbenchStoreApi = ReturnType<typeof createWorkbenchStore>;
