import type { PlanDocCardData } from "@/lib/chat/types";
import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type {
  AgentInterruptPayload,
  AgentResumePayload,
  AgentTurnMode,
  SlashCommand,
} from "@/lib/unified-agent/graph";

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

export interface AuthMeResponse {
  configured: boolean;
  dbConfigured: boolean;
  missingVars: string[];
  appUrl: string;
  callbackUrl: string;
  webhookUrl: string;
  appSlug: string | null;
  installUrl: string | null;
  user: {
    id: string;
    githubUserId: number;
    login: string;
    name: string | null;
    avatarUrl: string | null;
    email: string | null;
  } | null;
  installations: Array<{
    installationId: number;
    accountLogin: string;
    accountType: string;
    accountAvatarUrl: string | null;
    repositorySelection: string;
  }>;
}

export interface SessionItem {
  id: string;
  repoFullName: string;
  baseBranch: string | null;
  workBranch: string | null;
  sandboxId: string | null;
  taskPrompt: string;
  status: string;
  activeRunId?: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prState?: GitHubPullRequestState | null;
  createdAt: number;
  updatedAt: number;
}

export interface SandboxMeta {
  sandboxId: string;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
}

export type SessionInitStatus =
  | "idle"
  | "initializing"
  | "cloning"
  | "ready"
  | "error";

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
  loadingSessionDetail: boolean;
  deletingSessionIds: Record<string, boolean>;
  newSessionDialogOpen: boolean;
  diffPanelOpenByThread: Record<string, boolean>;
  sidebarOpen: boolean;
  desktopSidebarCollapsed: boolean;
  previewPlanDocByThread: Record<string, PlanDocCardData | null>;

  // 3. Composer & Active Session Config
  activeRepoFullName: string | null;
  activeBaseBranch: string | null;
  activeModel: string;
  inputText: string;
  localHint: string | null;
  copiedKey: string | null;

  // 4. Active Session & Streaming Telemetry
  threadId: string | null;
  activeRunId: string | null;
  authMode: string | null;
  sandboxMeta: SandboxMeta | null;
  activePrUrl: string | null;
  activePrNumber: number | null;
  activePrState: GitHubPullRequestState | null;
  closedPrDialogOpen: boolean;
  reopeningPr: boolean;
  sessionInitStatus: SessionInitStatus;
  sessionInitMessage: string;
  phaseBanner: string;
  activeTurnMode: AgentTurnMode | null;
  lastRequestType: "stream" | "resume";
  lastResumeAction: AgentResumePayload["action"] | null;
  lastTurnMode: AgentTurnMode | null;
  hadInterruptInTurn: boolean;

  // 5. HITL Interrupts (Clarification / Plan Review / Diff & PR Review)
  changedFiles: ChangedFileEntry[];
  diffText: string;
  pendingInterrupt: AgentInterruptPayload | null;
  prTitle: string;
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
  setClosedPrDialogOpen: (open: boolean) => void;
  setReopeningPr: (reopening: boolean) => void;
  setActivePrInfo: (info: {
    prUrl: string | null;
    prNumber: number | null;
    prState: GitHubPullRequestState | null;
  }) => void;
  setDiffPanelOpen: (open: boolean, threadId?: string) => void;
  toggleDiffPanel: (threadId?: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setDesktopSidebarCollapsed: (collapsed: boolean) => void;
  toggleDesktopSidebar: () => void;
  openPlanDocPreview: (doc: PlanDocCardData, threadId?: string) => void;
  closePlanDocPreview: (threadId?: string) => void;
  setLoadingSessionDetail: (loading: boolean) => void;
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
    pendingInterrupt: AgentInterruptPayload | null;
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
  applyTurnMode: (mode: AgentTurnMode) => void;
  setSandboxMeta: (meta: SandboxMeta | null) => void;
  setActiveRunId: (runId: string | null) => void;
  setPhaseBanner: (banner: string) => void;
  setActiveTurnMode: (mode: AgentTurnMode | null) => void;
  applyDiff: (changedFiles: ChangedFileEntry[], diff: string) => void;
  applyInterrupt: (payload: AgentInterruptPayload) => void;
  finishTurn: (opts: { isAbort?: boolean; isError?: boolean }) => void;
  handleStopCleanup: () => void;

  // HITL form inputs
  setPrTitle: (title: string) => void;
  setReviseFeedback: (feedback: string) => void;
}

export type WorkbenchStore = WorkbenchState & WorkbenchActions;
