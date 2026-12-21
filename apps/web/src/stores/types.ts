import type { RepoContextSummary } from "@cloudforge/repo-context";
import type {
  ContextStatusData,
  PlanDocCardData,
  SubagentCardData,
  SubagentTraceStreamEvent,
} from "@/lib/chat/types";
import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import type {
  AuthMeResponse,
  SandboxMeta,
  SessionItem,
} from "@/lib/shared/session-types";
import type {
  AgentInterruptPayload,
  AgentResumePayload,
  SlashCommand,
} from "@/lib/unified-agent/graph";

export type { AuthMeResponse, SandboxMeta, SessionItem };

export interface AuthNotice {
  kind: "error" | "success";
  text: string;
}

export interface ToastItem {
  id: string;
  kind: "success" | "error" | "info";
  text: string;
  position?: "bottom-right" | "top-center";
}

export type SessionInitStatus =
  | "idle"
  | "initializing"
  | "cloning"
  | "ready"
  | "error";

export type RightPanelTab = "diff" | "files" | "plan" | "subagent";

export type SubagentLiveTracePart =
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
      status: "running" | "completed" | "error";
      output?: string;
      durationMs?: number;
    };

export interface SubagentLiveTraceState {
  parts: SubagentLiveTracePart[];
  updatedAt: number;
}

export interface DiffSnapshotUpdate {
  changedFiles: ChangedFileEntry[];
  diffText: string;
  branchChangedFiles?: ChangedFileEntry[];
  branchDiffText?: string;
  unpushedCommitCount?: number;
  branchCommitCount?: number;
  suggestedCommitMessage?: string;
  autoOpenPanel?: boolean;
  clearPublishInterrupt?: boolean;
}

export interface WorkbenchState {
  // 1. Auth & GitHub App
  authState: AuthMeResponse | null;
  authLoaded: boolean;
  authNotice: AuthNotice | null;
  toasts: ToastItem[];
  showSetupGuide: boolean;
  authorizedRepos: AuthorizedRepository[];
  loadingRepos: boolean;

  // 2. Sessions & Shell UI
  sessions: SessionItem[];
  loadingSessions: boolean;
  deletingSessionIds: Record<string, boolean>;
  deleteConfirmSessionId: string | null;
  newSessionDialogOpen: boolean;
  rightPanelTabByThread: Record<string, RightPanelTab | null>;
  sidebarOpen: boolean;
  desktopSidebarCollapsed: boolean;
  previewPlanDocByThread: Record<string, PlanDocCardData | null>;
  inspectedSubagentIdByThread: Record<string, string | null>;
  subagentsByThread: Record<string, Record<string, SubagentCardData>>;
  liveSubagentTracesByThread: Record<
    string,
    Record<string, SubagentLiveTraceState>
  >;
  repoContextByThread: Record<string, RepoContextSummary | null>;
  contextStatusByThread: Record<string, ContextStatusData | null>;

  // 3. Composer & Active Session Config
  activeRepoFullName: string | null;
  activeBaseBranch: string | null;
  activeModel: string;
  inputText: string;
  localHint: string | null;
  copiedKey: string | null;

  // 4. Active Session & Streaming Telemetry
  threadId: string | null;
  /**
   * 按 thread 分片的活跃 Run ID 映射：
   * 全局单值会在切换会话的瞬间仍指向上一个会话的 Run，导致「停止生成」误取消其它会话的 Run。
   */
  activeRunIdByThread: Record<string, string | null>;
  authMode: string | null;
  sandboxMeta: SandboxMeta | null;
  activePrUrl: string | null;
  activePrNumber: number | null;
  activePrState: GitHubPullRequestState | null;
  closedPrDialogOpen: boolean;
  reopeningPr: boolean;
  sessionInitStatus: SessionInitStatus;
  sessionInitMessage: string;
  lastRequestType: "stream" | "resume";
  lastResumeAction: AgentResumePayload["action"] | null;
  hadInterruptInTurn: boolean;

  // 5. HITL Interrupts & Dual-Scope Diff (Local Uncommitted vs Whole Branch)
  changedFiles: ChangedFileEntry[];
  diffText: string;
  branchChangedFiles: ChangedFileEntry[];
  branchDiffText: string;
  unpushedCommitCount: number;
  branchCommitCount: number;
  suggestedCommitMessage: string;
  pendingInterrupt: AgentInterruptPayload | null;
  prTitle: string;
  prTitleDirty: boolean;
  reviseFeedback: string;
}

export interface WorkbenchActions {
  // Auth & GitHub async actions
  loadAuthState: (opts?: { autoOpenNewSession?: boolean }) => Promise<void>;
  loadAuthorizedRepos: () => Promise<AuthorizedRepository[]>;
  loadSessions: () => Promise<SessionItem[]>;
  logout: () => Promise<void>;
  setAuthNotice: (notice: AuthNotice | null) => void;
  pushToast: (toast: Omit<ToastItem, "id"> & { durationMs?: number }) => string;
  dismissToast: (id: string) => void;
  toggleSetupGuide: () => void;

  // Shell & Dialog controls
  setNewSessionDialogOpen: (open: boolean) => void;
  setDeleteConfirmSessionId: (sessionId: string | null) => void;
  setClosedPrDialogOpen: (open: boolean) => void;
  setReopeningPr: (reopening: boolean) => void;
  setActivePrInfo: (info: {
    prUrl: string | null;
    prNumber: number | null;
    prState: GitHubPullRequestState | null;
  }) => void;
  setRightPanelTab: (tab: RightPanelTab | null, threadId?: string) => void;
  toggleRightPanelTab: (tab: RightPanelTab, threadId?: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setDesktopSidebarCollapsed: (collapsed: boolean) => void;
  openPlanDocPreview: (doc: PlanDocCardData, threadId?: string) => void;
  closePlanDocPreview: (threadId?: string) => void;
  upsertSubagentCard: (threadId: string, card: SubagentCardData) => void;
  syncSubagentCardsFromCards: (
    threadId: string,
    cards: SubagentCardData[]
  ) => void;
  openSubagentInspector: (
    subagentId: string,
    card?: SubagentCardData,
    threadId?: string
  ) => void;
  closeSubagentInspector: (threadId?: string) => void;
  appendSubagentTraceEvent: (
    threadId: string,
    event: SubagentTraceStreamEvent
  ) => void;
  clearLiveSubagentTraces: (threadId: string) => void;
  setRepoContext: (
    threadId: string,
    summary: RepoContextSummary | null
  ) => void;
  setContextStatus: (
    threadId: string,
    status: ContextStatusData | null
  ) => void;
  setDeletingSession: (id: string, deleting: boolean) => void;

  // Session list & active session mutations
  upsertLocalSession: (session: SessionItem) => void;
  patchLocalSession: (id: string, patch: Partial<SessionItem>) => void;
  removeLocalSession: (id: string) => void;
  activateNewSession: (session: SessionItem, message: string) => void;
  hydrateActiveSession: (payload: {
    session: SessionItem;
    sandboxMeta: SandboxMeta | null;
    changedFiles: ChangedFileEntry[];
    diffText: string;
    branchChangedFiles?: ChangedFileEntry[];
    branchDiffText?: string;
    unpushedCommitCount?: number;
    branchCommitCount?: number;
    suggestedCommitMessage?: string;
    pendingInterrupt: AgentInterruptPayload | null;
    repoContext?: RepoContextSummary | null;
    contextStatus?: ContextStatusData | null;
  }) => void;
  setSessionInitState: (status: SessionInitStatus, message: string) => void;
  clearActiveSession: () => void;

  // Composer actions
  setActiveModel: (model: string) => void;
  setInputText: (text: string) => void;
  setLocalHint: (hint: string | null) => void;
  markCopied: (key: string, durationMs?: number) => void;

  // Streaming lifecycle actions
  prepareStreamTurn: (
    slashCommand: SlashCommand | null,
    content: string,
    targetThreadId?: string
  ) => void;
  prepareResumeTurn: (
    action: AgentResumePayload["action"],
    targetThreadId?: string
  ) => void;
  applyMeta: (meta: {
    threadId: string;
    model: string;
    authMode: string;
  }) => void;
  setSandboxMeta: (meta: SandboxMeta | null) => void;
  setActiveRunId: (threadId: string, runId: string | null) => void;
  applyDiff: (update: DiffSnapshotUpdate) => void;
  applyInterrupt: (payload: AgentInterruptPayload) => void;
  finishTurn: (opts: { isAbort?: boolean; isError?: boolean }) => void;
  handleStopCleanup: () => void;

  // HITL form inputs
  setPrTitle: (title: string) => void;
  setReviseFeedback: (feedback: string) => void;
}

export type WorkbenchStore = WorkbenchState & WorkbenchActions;

/**
 * selector 友好读取：获取指定会话当前活跃的 Run ID。
 */
export function selectActiveRunId(
  state: Pick<WorkbenchState, "activeRunIdByThread">,
  threadId: string | null | undefined
): string | null {
  if (!threadId) return null;
  return state.activeRunIdByThread[threadId] ?? null;
}
