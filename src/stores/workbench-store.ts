import { createStore } from "zustand/vanilla";
import { getAuthBootstrapAction, logoutAction } from "@/actions/auth";
import { listAuthorizedReposAction } from "@/actions/github";
import { listSessionsAction } from "@/actions/sessions";
import { DEFAULT_MODEL_LABEL } from "@/lib/chat/types";
import { buildFallbackAngularCommitMessage } from "@/lib/workbench/commit-message-format";
import type {
  SessionInitStatus,
  SessionItem,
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
  newSessionDialogOpen: false,
  rightPanelTabByThread: {},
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
  lastRequestType: "stream",
  lastResumeAction: null,
  hadInterruptInTurn: false,

  // 5. HITL Interrupts
  changedFiles: [],
  diffText: "",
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
        rightPanelTabByThread: {},
        previewPlanDocByThread: {},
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
        const nextTabMap = { ...state.rightPanelTabByThread };
        delete nextTabMap[id];
        const nextPlanMap = { ...state.previewPlanDocByThread };
        delete nextPlanMap[id];
        return {
          sessions: state.sessions.filter((s) => s.id !== id),
          rightPanelTabByThread: nextTabMap,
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
          lastRequestType: "stream",
          lastResumeAction: null,
          hadInterruptInTurn: false,
          changedFiles: [],
          diffText: "",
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

      const initMessage =
        initStatus === "initializing" || initStatus === "cloning"
          ? `正在为 ${session.repoFullName} 初始化 E2B 云端沙箱...`
          : initStatus === "error"
            ? `${session.repoFullName} 沙箱初始化失败，请删除后重新创建会话`
            : "";

      const defaultPublishTitle =
        isPublishInterrupt && pendingInterrupt?.kind === "publish_pr"
          ? pendingInterrupt.suggestedCommitMessage?.trim() ||
            buildFallbackAngularCommitMessage({
              changedFiles:
                pendingInterrupt.changedFiles.length > 0
                  ? pendingInterrupt.changedFiles
                  : changedFiles,
              summary: pendingInterrupt.summary,
              turnInput: session.taskPrompt,
              existingPrNumber:
                pendingInterrupt.existingPrNumber ??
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

        const nextPrTitle = isPublishInterrupt
          ? wasSamePublishInterrupt &&
            (state.prTitleDirty || Boolean(state.prTitle.trim()))
            ? state.prTitle
            : defaultPublishTitle
          : "";
        const nextPrTitleDirty = wasSamePublishInterrupt
          ? state.prTitleDirty
          : false;
        const nextReviseFeedback = wasSamePublishInterrupt
          ? state.reviseFeedback
          : "";

        const existingTab = state.rightPanelTabByThread[session.id];
        const nextTab =
          isPublishInterrupt && !wasSamePublishInterrupt
            ? "diff"
            : existingTab !== undefined
              ? existingTab
              : hasDiff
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
          sessionInitMessage: initMessage,
          hadInterruptInTurn:
            Boolean(pendingInterrupt) && !isPrMerged && !isPrClosed,
          changedFiles,
          diffText,
          pendingInterrupt: isPrMerged || isPrClosed ? null : pendingInterrupt,
          rightPanelTabByThread: nextTabMap,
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
        lastRequestType: "stream",
        lastResumeAction: null,
        hadInterruptInTurn: false,
        changedFiles: [],
        diffText: "",
        pendingInterrupt: null,
        localHint: null,
        inputText: "",
        prTitle: "",
        prTitleDirty: false,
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
          prTitle: "",
          prTitleDirty: false,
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
    setActiveRunId: (activeRunId) => set({ activeRunId }),

    applyDiff: (changedFiles, diffText) =>
      set((state) => {
        const hasDiff = changedFiles.length > 0 || Boolean(diffText.trim());
        if (!state.threadId) {
          return { changedFiles, diffText };
        }
        const currentTab = state.rightPanelTabByThread[state.threadId] ?? null;
        const nextTab = hasDiff
          ? "diff"
          : currentTab === "diff"
            ? null
            : currentTab;
        return {
          changedFiles,
          diffText,
          rightPanelTabByThread: {
            ...state.rightPanelTabByThread,
            [state.threadId]: nextTab,
          },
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
          activeRunId: null,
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

      set((state) => ({
        sessions: patchActiveSessionStatus(state),
        activeRunId: null,
        hadInterruptInTurn: true,
        pendingInterrupt: payload,
        changedFiles: payload.changedFiles ?? [],
        diffText: payload.diff ?? "",
        prTitle: suggestedCommitTitle,
        prTitleDirty: false,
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
      }));
    },

    finishTurn: ({ isAbort, isError }) => {
      const { hadInterruptInTurn, lastRequestType, lastResumeAction } = get();

      if (isAbort || isError || hadInterruptInTurn) {
        set({ activeRunId: null });
        return;
      }

      if (lastRequestType === "resume" && lastResumeAction === "approve_pr") {
        set((state) => ({
          activeRunId: null,
          pendingInterrupt: null,
          changedFiles: [],
          diffText: "",
          prTitle: "",
          prTitleDirty: false,
          ...(state.threadId &&
          state.rightPanelTabByThread[state.threadId] === "diff"
            ? {
                rightPanelTabByThread: {
                  ...state.rightPanelTabByThread,
                  [state.threadId]: null,
                },
              }
            : {}),
        }));
        return;
      }

      set({
        activeRunId: null,
        pendingInterrupt: null,
      });
    },

    handleStopCleanup: () => set({ activeRunId: null }),

    // --- HITL form inputs ---
    setPrTitle: (prTitle) => set({ prTitle, prTitleDirty: true }),
    setReviseFeedback: (reviseFeedback) => set({ reviseFeedback }),
  }));
}

export type WorkbenchStoreApi = ReturnType<typeof createWorkbenchStore>;
