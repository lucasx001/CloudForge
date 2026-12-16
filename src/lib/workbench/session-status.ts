import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import type { SessionInitStatus, SessionItem } from "@/stores/types";

export type SessionVisualStatusKey =
  | "initializing"
  | "cloning"
  | "running"
  | "awaiting_approval"
  | "awaiting_clarification"
  | "awaiting_plan_review"
  | "pr_merged"
  | "pr_closed"
  | "pr_open"
  | "failed"
  | "completed"
  | "ready"
  | "stopped";

export type SessionStatusIconName =
  | "loader"
  | "file-diff"
  | "message-question"
  | "file-check"
  | "git-merge"
  | "git-pr-closed"
  | "git-pr"
  | "alert-circle"
  | "check-circle"
  | "check-dot"
  | "pause-circle";

export interface SessionStatusVisualMeta {
  key: SessionVisualStatusKey;
  label: string;
  shortLabel: string;
  icon: SessionStatusIconName;
  spinIcon?: boolean;
  /** 方案 A：胶囊徽章（底色 + 细边框 + 语义色文字），亮/暗色模式自适应 */
  pillClassName: string;
  /** 图标与主文案语义色 */
  iconClassName: string;
  /** Sidebar 卡片左侧 2px 语义竖条（仅活跃/待办/出错态启用） */
  accentBarClassName: string | null;
  /** 详情页 StatusBar 整条轻度语义底纹（8%~10% 透明度） */
  bannerClassName: string;
  /** 是否为已归档/完成态（Sidebar 标题略微降低对比度） */
  isArchived?: boolean;
  /** 是否为锁定只读态 */
  isLocked?: boolean;
}

export interface PrBadgeVisualMeta {
  state: GitHubPullRequestState;
  label: string;
  className: string;
  iconClassName: string;
}

export function getPrBadgeVisualMeta(
  prState: GitHubPullRequestState | null | undefined,
  prNumber: number
): PrBadgeVisualMeta {
  if (prState === "merged") {
    return {
      state: "merged",
      label: `PR #${prNumber} · 已合并`,
      className:
        "border-purple-500/30 bg-purple-500/10 text-purple-700 hover:bg-purple-500/15 dark:text-purple-300",
      iconClassName: "text-purple-600 dark:text-purple-400",
    };
  }
  if (prState === "closed") {
    return {
      state: "closed",
      label: `PR #${prNumber} · 已关闭`,
      className:
        "border-rose-500/25 bg-rose-500/10 text-rose-700 hover:bg-rose-500/15 dark:text-rose-300",
      iconClassName: "text-rose-600 dark:text-rose-400",
    };
  }
  return {
    state: "open",
    label: `PR #${prNumber} · 进行中`,
    className:
      "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300",
    iconClassName: "text-emerald-600 dark:text-emerald-400",
  };
}

function buildStatusMeta(
  key: SessionVisualStatusKey,
  prNumber?: number | null
): SessionStatusVisualMeta {
  switch (key) {
    case "initializing":
      return {
        key,
        label: "初始化沙箱",
        shortLabel: "初始化沙箱",
        icon: "loader",
        spinIcon: true,
        pillClassName:
          "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
        iconClassName: "text-sky-600 dark:text-sky-400",
        accentBarClassName: "bg-sky-500",
        bannerClassName:
          "border-sky-500/20 bg-sky-500/[0.08] text-sky-900 dark:text-sky-100",
      };

    case "cloning":
      return {
        key,
        label: "克隆仓库中",
        shortLabel: "克隆仓库中",
        icon: "loader",
        spinIcon: true,
        pillClassName:
          "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
        iconClassName: "text-sky-600 dark:text-sky-400",
        accentBarClassName: "bg-sky-500",
        bannerClassName:
          "border-sky-500/20 bg-sky-500/[0.08] text-sky-900 dark:text-sky-100",
      };

    case "running":
      return {
        key,
        label: "正在进行任务",
        shortLabel: "运行中",
        icon: "loader",
        spinIcon: true,
        pillClassName:
          "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
        iconClassName: "text-sky-600 dark:text-sky-400",
        accentBarClassName: "bg-sky-500",
        bannerClassName:
          "border-sky-500/20 bg-sky-500/[0.08] text-sky-900 dark:text-sky-100",
      };

    case "awaiting_approval":
      return {
        key,
        label: "等待审批 Diff",
        shortLabel: "待审阅 Diff",
        icon: "file-diff",
        pillClassName:
          "border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-300",
        iconClassName: "text-amber-600 dark:text-amber-400",
        accentBarClassName: "bg-amber-500",
        bannerClassName:
          "border-amber-500/25 bg-amber-500/[0.09] text-amber-950 dark:text-amber-100",
      };

    case "awaiting_clarification":
      return {
        key,
        label: "等待回答问题",
        shortLabel: "待回答问题",
        icon: "message-question",
        pillClassName:
          "border-orange-500/30 bg-orange-500/12 text-orange-800 dark:text-orange-300",
        iconClassName: "text-orange-600 dark:text-orange-400",
        accentBarClassName: "bg-orange-500",
        bannerClassName:
          "border-orange-500/25 bg-orange-500/[0.09] text-orange-950 dark:text-orange-100",
      };

    case "awaiting_plan_review":
      return {
        key,
        label: "等待审阅规划",
        shortLabel: "待审阅规划",
        icon: "file-check",
        pillClassName:
          "border-indigo-500/30 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300",
        iconClassName: "text-indigo-600 dark:text-indigo-400",
        accentBarClassName: "bg-indigo-500",
        bannerClassName:
          "border-indigo-500/25 bg-indigo-500/[0.09] text-indigo-950 dark:text-indigo-100",
      };

    case "pr_merged":
      return {
        key,
        label: prNumber ? `PR #${prNumber} 已合并 · 已锁定` : "PR 已合并 · 已锁定",
        shortLabel: prNumber ? `PR #${prNumber} · 已合并` : "PR 已合并",
        icon: "git-merge",
        pillClassName:
          "border-purple-500/30 bg-purple-500/12 text-purple-700 dark:text-purple-300",
        iconClassName: "text-purple-600 dark:text-purple-400",
        accentBarClassName: null,
        bannerClassName:
          "border-purple-500/25 bg-purple-500/[0.09] text-purple-950 dark:text-purple-100",
        isArchived: true,
        isLocked: true,
      };

    case "pr_closed":
      return {
        key,
        label: prNumber ? `PR #${prNumber} 已关闭` : "PR 已关闭",
        shortLabel: prNumber ? `PR #${prNumber} · 已关闭` : "PR 已关闭",
        icon: "git-pr-closed",
        pillClassName:
          "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
        iconClassName: "text-rose-600 dark:text-rose-400",
        accentBarClassName: null,
        bannerClassName:
          "border-rose-500/25 bg-rose-500/[0.08] text-rose-950 dark:text-rose-100",
        isArchived: true,
      };

    case "pr_open":
      return {
        key,
        label: prNumber ? `PR #${prNumber} 进行中` : "PR 进行中",
        shortLabel: prNumber ? `PR #${prNumber} · 进行中` : "PR 进行中",
        icon: "git-pr",
        pillClassName:
          "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        iconClassName: "text-emerald-600 dark:text-emerald-400",
        accentBarClassName: null,
        bannerClassName:
          "border-emerald-500/20 bg-emerald-500/[0.08] text-emerald-950 dark:text-emerald-100",
      };

    case "failed":
      return {
        key,
        label: "执行出错",
        shortLabel: "执行出错",
        icon: "alert-circle",
        pillClassName:
          "border-red-500/35 bg-red-500/12 text-red-700 dark:text-red-300",
        iconClassName: "text-red-600 dark:text-red-400",
        accentBarClassName: "bg-red-500",
        bannerClassName:
          "border-red-500/30 bg-red-500/[0.10] text-red-950 dark:text-red-100",
      };

    case "completed":
      return {
        key,
        label: "已完成",
        shortLabel: "已完成",
        icon: "check-circle",
        pillClassName:
          "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        iconClassName: "text-emerald-600 dark:text-emerald-400",
        accentBarClassName: null,
        bannerClassName: "border-border bg-secondary/25 text-muted-foreground",
      };

    case "ready":
      return {
        key,
        label: "待开始",
        shortLabel: "待开始",
        icon: "check-dot",
        pillClassName:
          "border-emerald-500/20 bg-emerald-500/[0.07] text-emerald-700 dark:text-emerald-300",
        iconClassName: "text-emerald-500",
        accentBarClassName: null,
        bannerClassName: "border-border bg-secondary/25 text-muted-foreground",
      };

    case "stopped":
    default:
      return {
        key: "stopped",
        label: "已停止",
        shortLabel: "已停止",
        icon: "pause-circle",
        pillClassName:
          "border-border bg-secondary/60 text-muted-foreground",
        iconClassName: "text-muted-foreground",
        accentBarClassName: null,
        bannerClassName: "border-border bg-secondary/25 text-muted-foreground",
      };
  }
}

function hasSessionConversation(taskPrompt?: string | null): boolean {
  const trimmed = taskPrompt?.trim() ?? "";
  return Boolean(trimmed) && trimmed !== "新会话";
}

/**
 * 根据会话列表条目推导统一视觉状态（左侧 Sidebar 使用）。
 */
export function resolveSessionListStatusMeta(
  session: Pick<
    SessionItem,
    "status" | "activeRunId" | "sandboxId" | "prNumber" | "prState" | "taskPrompt"
  >
): SessionStatusVisualMeta {
  if (session.status === "initializing") {
    return buildStatusMeta("initializing", session.prNumber);
  }
  if (session.status === "cloning") {
    return buildStatusMeta("cloning", session.prNumber);
  }
  if (session.status === "running" || Boolean(session.activeRunId)) {
    return buildStatusMeta("running", session.prNumber);
  }
  if (session.status === "awaiting_approval") {
    return buildStatusMeta("awaiting_approval", session.prNumber);
  }
  if (session.status === "awaiting_clarification") {
    return buildStatusMeta("awaiting_clarification", session.prNumber);
  }
  if (session.status === "awaiting_plan_review") {
    return buildStatusMeta("awaiting_plan_review", session.prNumber);
  }
  if (session.status === "pr_merged" || session.prState === "merged") {
    return buildStatusMeta("pr_merged", session.prNumber);
  }
  if (session.status === "pr_closed" || session.prState === "closed") {
    return buildStatusMeta("pr_closed", session.prNumber);
  }
  if (session.status === "failed") {
    return buildStatusMeta("failed", session.prNumber);
  }
  if ((session.status === "pr_open" || session.prState === "open") && session.prNumber) {
    return buildStatusMeta("pr_open", session.prNumber);
  }
  if (
    session.sandboxId ||
    session.status === "ready" ||
    session.status === "completed"
  ) {
    return buildStatusMeta(
      hasSessionConversation(session.taskPrompt) ? "completed" : "ready",
      session.prNumber
    );
  }
  return buildStatusMeta("stopped", session.prNumber);
}

/**
 * 根据当前激活会话的实时交互态推导统一视觉状态（详情页 Header & StatusBar 共用）。
 */
export function resolveActiveSessionStatusMeta(params: {
  running: boolean;
  hasError?: boolean;
  sessionInitStatus: SessionInitStatus;
  pendingInterrupt: AgentInterruptPayload | null;
  activePrState: GitHubPullRequestState | null;
  activePrNumber: number | null;
  activeSessionStatus?: string | null;
  activeTaskPrompt?: string | null;
  hasSandbox: boolean;
}): SessionStatusVisualMeta {
  const {
    running,
    hasError,
    sessionInitStatus,
    pendingInterrupt,
    activePrState,
    activePrNumber,
    activeSessionStatus,
    activeTaskPrompt,
    hasSandbox,
  } = params;

  if (sessionInitStatus === "initializing") {
    return buildStatusMeta("initializing", activePrNumber);
  }
  if (sessionInitStatus === "cloning") {
    return buildStatusMeta("cloning", activePrNumber);
  }
  if (running) {
    return buildStatusMeta("running", activePrNumber);
  }
  if (activePrState === "merged" || activeSessionStatus === "pr_merged") {
    return buildStatusMeta("pr_merged", activePrNumber);
  }
  if (activePrState === "closed" || activeSessionStatus === "pr_closed") {
    return buildStatusMeta("pr_closed", activePrNumber);
  }
  if (pendingInterrupt?.kind === "publish_pr") {
    return buildStatusMeta("awaiting_approval", activePrNumber);
  }
  if (pendingInterrupt?.kind === "clarification") {
    return buildStatusMeta("awaiting_clarification", activePrNumber);
  }
  if (pendingInterrupt?.kind === "plan_review") {
    return buildStatusMeta("awaiting_plan_review", activePrNumber);
  }
  if (
    hasError ||
    sessionInitStatus === "error" ||
    activeSessionStatus === "failed"
  ) {
    return buildStatusMeta("failed", activePrNumber);
  }
  if (
    (activePrState === "open" || activeSessionStatus === "pr_open") &&
    activePrNumber
  ) {
    return buildStatusMeta("pr_open", activePrNumber);
  }
  if (
    hasSandbox ||
    activeSessionStatus === "ready" ||
    activeSessionStatus === "completed"
  ) {
    return buildStatusMeta(
      hasSessionConversation(activeTaskPrompt) ? "completed" : "ready",
      activePrNumber
    );
  }
  return buildStatusMeta("stopped", activePrNumber);
}
