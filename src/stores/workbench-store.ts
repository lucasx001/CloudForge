import { createStore } from "zustand/vanilla";
import { getAuthBootstrapAction, logoutAction } from "@/actions/auth";
import { listAuthorizedReposAction } from "@/actions/github";
import { listSessionsAction } from "@/actions/sessions";
import { DEFAULT_MODEL_LABEL } from "@/lib/chat/types";
import type {
  SessionInitStatus,
  SessionItem,
  WorkbenchState,
  WorkbenchStore,
} from "@/stores/types";

const INITIAL_BANNER =
  "请先在左侧点击「新建会话」，选择一个已授权的 GitHub 仓库并初始化 E2B 沙箱";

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

function mergeServerSessions(
  localSessions: SessionItem[],
  serverSessions: SessionItem[]
): SessionItem[] {
  const serverIds = new Set(serverSessions.map((s) => s.id));
  const maxServerUpdatedAt = serverSessions.reduce(
    (max, item) => (item.updatedAt > max ? item.updatedAt : max),
    0
  );
  // 本地尚在创建中且未落库的会话始终置顶，避免客户端时钟落后于服务端时钟导致新建会话被挤下去
  const pendingLocal = localSessions
    .filter(
      (s) =>
        !serverIds.has(s.id) &&
        (s.status === "initializing" || s.status === "cloning")
    )
    .map((s) =>
      s.updatedAt <= maxServerUpdatedAt
        ? { ...s, updatedAt: maxServerUpdatedAt + 1 }
        : s
    );
  return sortSessionsByUpdatedAt([...pendingLocal, ...serverSessions]);
}

export const defaultWorkbenchState: WorkbenchState = {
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
  loadingSessionDetail: false,
  deletingSessionIds: {},
  newSessionDialogOpen: false,
  diffPanelOpenByThread: {},
  sidebarOpen: false,
  desktopSidebarCollapsed: false,
  previewPlanDocByThread: {},

  // 3. Composer & Active Session Config
  activeRepoFullName: null,
  activeBaseBranch: null,
  activeModel: DEFAULT_MODEL_LABEL,
  inputText: "",
  localHint: null,
  copiedKey: null,

  // 4. Active Session & Streaming Telemetry
  threadId: null,
  activeRunId: null,
  authMode: null,
  sandboxMeta: null,
  activePrUrl: null,
  activePrNumber: null,
  activePrState: null,
  closedPrDialogOpen: false,
  reopeningPr: false,
  sessionInitStatus: "idle",
  sessionInitMessage: "",
  phaseBanner: INITIAL_BANNER,
  activeTurnMode: null,
  lastRequestType: "stream",
  lastResumeAction: null,
  lastTurnMode: null,
  hadInterruptInTurn: false,

  // 5. HITL Interrupts
  changedFiles: [],
  diffText: "",
  pendingInterrupt: null,
  prTitle: "",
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
        activeRunId: null,
        activeRepoFullName: null,
        activeBaseBranch: null,
        sandboxMeta: null,
        activePrUrl: null,
        activePrNumber: null,
        activePrState: null,
        closedPrDialogOpen: false,
        reopeningPr: false,
        sessionInitStatus: "idle",
        sessionInitMessage: "",
        changedFiles: [],
        diffText: "",
        pendingInterrupt: null,
        diffPanelOpenByThread: {},
        previewPlanDocByThread: {},
        phaseBanner: INITIAL_BANNER,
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
    setClosedPrDialogOpen: (closedPrDialogOpen) => set({ closedPrDialogOpen }),
    setReopeningPr: (reopeningPr) => set({ reopeningPr }),
    setActivePrInfo: ({ prUrl, prNumber, prState }) =>
      set({
        activePrUrl: prUrl,
        activePrNumber: prNumber,
        activePrState: prState,
      }),
    setDiffPanelOpen: (open, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const shouldClosePlan =
          open && Boolean(state.previewPlanDocByThread[targetId]);
        if (
          state.diffPanelOpenByThread[targetId] === open &&
          !shouldClosePlan
        ) {
          return state;
        }
        let nextPlanMap = state.previewPlanDocByThread;
        if (shouldClosePlan) {
          nextPlanMap = { ...state.previewPlanDocByThread };
          delete nextPlanMap[targetId];
        }
        return {
          diffPanelOpenByThread: {
            ...state.diffPanelOpenByThread,
            [targetId]: open,
          },
          previewPlanDocByThread: nextPlanMap,
        };
      }),
    toggleDiffPanel: (threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const nextOpen = !Boolean(state.diffPanelOpenByThread[targetId]);
        let nextPlanMap = state.previewPlanDocByThread;
        if (nextOpen && state.previewPlanDocByThread[targetId]) {
          nextPlanMap = { ...state.previewPlanDocByThread };
          delete nextPlanMap[targetId];
        }
        return {
          diffPanelOpenByThread: {
            ...state.diffPanelOpenByThread,
            [targetId]: nextOpen,
          },
          previewPlanDocByThread: nextPlanMap,
        };
      }),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setDesktopSidebarCollapsed: (desktopSidebarCollapsed) =>
      set({ desktopSidebarCollapsed }),
    toggleDesktopSidebar: () =>
      set((state) => ({
        desktopSidebarCollapsed: !state.desktopSidebarCollapsed,
      })),
    openPlanDocPreview: (doc, threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId) return state;
        const nextDiffMap = state.diffPanelOpenByThread[targetId]
          ? {
              ...state.diffPanelOpenByThread,
              [targetId]: false,
            }
          : state.diffPanelOpenByThread;
        return {
          diffPanelOpenByThread: nextDiffMap,
          previewPlanDocByThread: {
            ...state.previewPlanDocByThread,
            [targetId]: doc,
          },
        };
      }),
    closePlanDocPreview: (threadId) =>
      set((state) => {
        const targetId = threadId ?? state.threadId;
        if (!targetId || !state.previewPlanDocByThread[targetId]) return state;
        const next = { ...state.previewPlanDocByThread };
        delete next[targetId];
        return { previewPlanDocByThread: next };
      }),
    setLoadingSessionDetail: (loadingSessionDetail) =>
      set({ loadingSessionDetail }),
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
        const filtered = state.sessions.filter((s) => s.id !== session.id);
        return {
          sessions: sortSessionsByUpdatedAt([session, ...filtered]),
        };
      }),

    patchLocalSession: (id, patch) =>
      set((state) => ({
        sessions: sortSessionsByUpdatedAt(
          state.sessions.map((s) => (s.id === id ? { ...s, ...patch } : s))
        ),
      })),

    removeLocalSession: (id) =>
      set((state) => {
        const nextDiffMap = { ...state.diffPanelOpenByThread };
        delete nextDiffMap[id];
        const nextPlanMap = { ...state.previewPlanDocByThread };
        delete nextPlanMap[id];
        return {
          sessions: state.sessions.filter((s) => s.id !== id),
          diffPanelOpenByThread: nextDiffMap,
          previewPlanDocByThread: nextPlanMap,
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
          activeRunId: null,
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
          phaseBanner: message,
          activeTurnMode: null,
          lastRequestType: "stream",
          lastResumeAction: null,
          lastTurnMode: null,
          hadInterruptInTurn: false,
          changedFiles: [],
          diffText: "",
          pendingInterrupt: null,
          diffPanelOpenByThread: {
            ...state.diffPanelOpenByThread,
            [session.id]: false,
          },
          localHint: null,
          inputText: "",
          prTitle: "",
          reviseFeedback: "",
          sidebarOpen: false,
        };
      }),

    hydrateActiveSession: ({
      session,
      sandboxMeta,
      changedFiles,
      diffText,
      pendingInterrupt,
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
      const hasDiff =
        isPublishInterrupt ||
        changedFiles.length > 0 ||
        Boolean(diffText.trim());

      const banner = isPrMerged
        ? `PR #${session.prNumber} 已合并，当前会话已完成并销毁沙箱（禁止继续修改）`
        : isPrClosed
          ? `PR #${session.prNumber} 已关闭且沙箱已销毁，请先 Reopen 该 PR 并重新分配沙箱`
          : pendingInterrupt?.kind === "clarification"
            ? "Agent 提出了需要确认的问题，请在下方选择选项或补充说明后继续"
            : pendingInterrupt?.kind === "plan_review"
              ? "implement.md 规划文档已就绪：请审阅后选择确认实施、修改规划或暂不实施"
              : isPublishInterrupt
                ? session.prNumber
                  ? `云端改动已就绪：请在右侧审阅 Diff，可推送更新到 PR #${session.prNumber} 或继续修改`
                  : "云端改动已就绪：请在右侧审阅 Diff，可创建 PR、继续修改或暂不推送"
                : initStatus === "initializing" || initStatus === "cloning"
                  ? `正在为 ${session.repoFullName} 初始化 E2B 云端沙箱...`
                  : initStatus === "error"
                    ? `${session.repoFullName} 沙箱初始化失败，请删除后重新创建会话`
                    : prState === "open" && session.prNumber
                      ? `PR #${session.prNumber} 处于开启状态，云端沙箱持续保留，可继续对话修改该 PR`
                      : sandboxMeta
                        ? `E2B 沙箱已就绪（${session.repoFullName} · ${sandboxMeta.workBranch}）`
                        : `已切换至会话 ${session.repoFullName}`;

      set((state) => {
        const existingDiffOpen = state.diffPanelOpenByThread[session.id];
        const nextDiffPanelOpen =
          existingDiffOpen !== undefined ? existingDiffOpen : hasDiff;
        const nextDiffMap =
          existingDiffOpen === nextDiffPanelOpen
            ? state.diffPanelOpenByThread
            : {
                ...state.diffPanelOpenByThread,
                [session.id]: nextDiffPanelOpen,
              };

        return {
          threadId: session.id,
          activeRunId: session.activeRunId ?? null,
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
          sessionInitMessage: banner,
          phaseBanner: banner,
          activeTurnMode: null,
          hadInterruptInTurn:
            Boolean(pendingInterrupt) && !isPrMerged && !isPrClosed,
          changedFiles,
          diffText,
          pendingInterrupt: isPrMerged || isPrClosed ? null : pendingInterrupt,
          diffPanelOpenByThread: nextDiffMap,
          localHint: null,
          prTitle: isPublishInterrupt
            ? session.prNumber
              ? `chore: update PR #${session.prNumber}`
              : `[CloudForge] ${(session.taskPrompt || "Update").slice(0, 60)}`
            : "",
          reviseFeedback: "",
          sidebarOpen: false,
        };
      });
    },

    setSessionInitState: (sessionInitStatus, sessionInitMessage) =>
      set({
        sessionInitStatus,
        sessionInitMessage,
        phaseBanner: sessionInitMessage,
      }),

    clearActiveSession: () =>
      set({
        threadId: null,
        activeRunId: null,
        activeRepoFullName: null,
        activeBaseBranch: null,
        authMode: null,
        sandboxMeta: null,
        activePrUrl: null,
        activePrNumber: null,
        activePrState: null,
        closedPrDialogOpen: false,
        reopeningPr: false,
        sessionInitStatus: "idle",
        sessionInitMessage: "",
        phaseBanner: INITIAL_BANNER,
        activeTurnMode: null,
        lastRequestType: "stream",
        lastResumeAction: null,
        lastTurnMode: null,
        hadInterruptInTurn: false,
        changedFiles: [],
        diffText: "",
        pendingInterrupt: null,
        localHint: null,
        inputText: "",
        prTitle: "",
        reviseFeedback: "",
      }),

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
          slashCommand === "plan" ? `/plan ${content}` : content;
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
          prTitle: `[CloudForge] ${content.slice(0, 60)}`,
          lastRequestType: "stream",
          lastResumeAction: null,
          lastTurnMode: slashCommand === "plan" ? "plan" : "agent",
          hadInterruptInTurn: false,
        };
      }),

    prepareResumeTurn: (action, targetThreadId) =>
      set((state) => {
        const activeId = targetThreadId ?? state.threadId;
        const nextMode =
          action === "revise_plan"
            ? "plan"
            : action === "approve_plan"
              ? "agent"
              : state.lastTurnMode ?? "agent";
        const banner =
          action === "answer_clarification"
            ? "已提交你的选择，Agent 正在根据反馈继续执行..."
            : action === "approve_plan"
              ? "已批准 implement.md，Agent 正在按规划开始实施代码..."
              : action === "revise_plan"
                ? "已提交修改意见，Agent 正在更新 implement.md..."
                : action === "cancel_plan"
                  ? "正在保留规划文档并结束本轮..."
                  : action === "approve_pr"
                    ? state.activePrNumber
                      ? `正在推送新提交并更新 PR #${state.activePrNumber}...`
                      : "正在推送分支并创建 Pull Request..."
                    : action === "revise"
                      ? "已提交修改意见，Agent 正在继续调整代码..."
                      : "正在保留云端沙箱并结束本轮审阅...";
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
          lastTurnMode: nextMode,
          activeTurnMode: nextMode,
          hadInterruptInTurn: false,
          phaseBanner: banner,
        };
      }),

    applyMeta: ({ threadId, model, authMode }) =>
      set((state) => {
        if (state.threadId && threadId && state.threadId !== threadId) {
          return state;
        }
        return { threadId, activeModel: model, authMode };
      }),

    applyTurnMode: (mode) => {
      const model = get().activeModel;
      const banner =
        mode === "plan"
          ? `Plan 模式：正在探索代码库并规划 implement.md（${model}）...`
          : `Agent 正在自主分析与执行（${model}）...`;
      set({
        activeTurnMode: mode,
        lastTurnMode: mode,
        phaseBanner: banner,
      });
    },

    setSandboxMeta: (sandboxMeta) => set({ sandboxMeta }),
    setActiveRunId: (activeRunId) => set({ activeRunId }),
    setPhaseBanner: (phaseBanner) => set({ phaseBanner }),
    setActiveTurnMode: (activeTurnMode) => set({ activeTurnMode }),

    applyDiff: (changedFiles, diffText) =>
      set((state) => {
        const hasDiff = changedFiles.length > 0 || Boolean(diffText.trim());
        if (!state.threadId) {
          return { changedFiles, diffText };
        }
        let nextPlanMap = state.previewPlanDocByThread;
        if (hasDiff && state.previewPlanDocByThread[state.threadId]) {
          nextPlanMap = { ...state.previewPlanDocByThread };
          delete nextPlanMap[state.threadId];
        }
        return {
          changedFiles,
          diffText,
          diffPanelOpenByThread: {
            ...state.diffPanelOpenByThread,
            [state.threadId]: hasDiff,
          },
          previewPlanDocByThread: nextPlanMap,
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

      if (payload.kind === "clarification") {
        set((state) => ({
          sessions: patchActiveSessionStatus(state),
          activeRunId: null,
          hadInterruptInTurn: true,
          pendingInterrupt: payload,
          phaseBanner:
            "Agent 提出了需要确认的问题，请选择 A/B/C 选项或补充说明后继续",
        }));
        return;
      }

      if (payload.kind === "plan_review") {
        set((state) => ({
          sessions: patchActiveSessionStatus(state),
          activeRunId: null,
          hadInterruptInTurn: true,
          pendingInterrupt: payload,
          phaseBanner:
            "implement.md 已生成：请审阅方案后点击「确认并开始实施」或提出修改意见",
        }));
        return;
      }

      set((state) => {
        let nextPlanMap = state.previewPlanDocByThread;
        if (state.threadId && state.previewPlanDocByThread[state.threadId]) {
          nextPlanMap = { ...state.previewPlanDocByThread };
          delete nextPlanMap[state.threadId];
        }
        return {
          sessions: patchActiveSessionStatus(state),
          activeRunId: null,
          hadInterruptInTurn: true,
          pendingInterrupt: payload,
          changedFiles: payload.changedFiles ?? [],
          diffText: payload.diff ?? "",
          ...(state.threadId
            ? {
                diffPanelOpenByThread: {
                  ...state.diffPanelOpenByThread,
                  [state.threadId]: true,
                },
                previewPlanDocByThread: nextPlanMap,
              }
            : {}),
          ...(payload.existingPrNumber
            ? {
                activePrNumber: payload.existingPrNumber,
                activePrUrl: payload.existingPrUrl ?? state.activePrUrl,
                activePrState: "open",
                prTitle: `chore: update PR #${payload.existingPrNumber}`,
              }
            : {}),
          phaseBanner: payload.existingPrNumber
            ? `云端改动已就绪：请在右侧审阅 Diff，可推送更新到 PR #${payload.existingPrNumber} 或继续修改`
            : "云端改动已就绪：请在右侧审阅 Diff，可创建 PR、继续修改或暂不推送",
        };
      });
    },

    finishTurn: ({ isAbort, isError }) => {
      const {
        hadInterruptInTurn,
        lastRequestType,
        lastResumeAction,
        lastTurnMode,
      } = get();

      if (isAbort || isError) {
        set({ activeTurnMode: null, activeRunId: null });
        return;
      }

      if (hadInterruptInTurn) {
        set({ activeTurnMode: null, activeRunId: null });
        return;
      }

      if (lastRequestType === "resume" && lastResumeAction === "approve_pr") {
        const prNum = get().activePrNumber;
        set((state) => ({
          activeTurnMode: null,
          activeRunId: null,
          pendingInterrupt: null,
          changedFiles: [],
          diffText: "",
          ...(state.threadId
            ? {
                diffPanelOpenByThread: {
                  ...state.diffPanelOpenByThread,
                  [state.threadId]: false,
                },
              }
            : {}),
          phaseBanner: prNum
            ? `PR #${prNum} 已同步到 GitHub，云端沙箱继续保留，可随时在当前会话继续修改该 PR`
            : "PR 已同步到 GitHub，云端沙箱继续保留，可随时在当前会话继续修改该 PR",
        }));
        return;
      }

      if (lastRequestType === "resume" && lastResumeAction === "finish") {
        set({
          activeTurnMode: null,
          activeRunId: null,
          pendingInterrupt: null,
          phaseBanner:
            "已保留当前改动与云端沙箱，可继续对话、完善代码或随时推送 PR",
        });
        return;
      }

      if (lastResumeAction === "cancel_plan" || lastTurnMode === "plan") {
        set({
          activeTurnMode: null,
          activeRunId: null,
          pendingInterrupt: null,
          phaseBanner:
            "implement.md 规划已保留在当前会话中，随时可继续讨论或要求按方案实施",
        });
        return;
      }

      set({
        activeTurnMode: null,
        activeRunId: null,
        pendingInterrupt: null,
        phaseBanner: "已完成，可继续提问、输入 /plan 规划或直接要求改代码",
      });
    },

    handleStopCleanup: () =>
      set({
        activeTurnMode: null,
        activeRunId: null,
        phaseBanner: "已停止云端后台任务（当前会话的 E2B 沙箱保持运行）",
      }),

    // --- HITL form inputs ---
    setPrTitle: (prTitle) => set({ prTitle }),
    setReviseFeedback: (reviseFeedback) => set({ reviseFeedback }),
  }));
}

export type WorkbenchStoreApi = ReturnType<typeof createWorkbenchStore>;
