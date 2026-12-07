export const GITHUB_INSTALL_POPUP_NAME = "cloudforge_github_install";
export const GITHUB_INSTALL_MESSAGE_TYPE = "cloudforge:github-install-complete";

export interface GitHubInstallCompleteMessage {
  type: typeof GITHUB_INSTALL_MESSAGE_TYPE;
  kind: "installed" | "requested" | "error";
  errorText?: string;
}

let pendingGitHubAuthSync = false;

export function markPendingGitHubAuthSync(pending: boolean): void {
  pendingGitHubAuthSync = pending;
}

export function consumePendingGitHubAuthSync(): boolean {
  if (!pendingGitHubAuthSync) return false;
  pendingGitHubAuthSync = false;
  return true;
}

/**
 * 打开 GitHub App 仓库授权页面：
 * - 优先以居中弹窗打开，GitHub 回调 /api/auth/github/callback?setup_action=... 后自动关闭弹窗并通知主窗口刷新仓库列表；
 * - 若浏览器拦截弹窗，则平滑降级为当前页跳转；
 * - 即使用户在 GitHub 配置页未触发自动跳转而手动关闭弹窗，主窗口回到焦点时也会自动重新同步授权仓库。
 */
export function openGitHubInstallFlow(installUrl: string): void {
  markPendingGitHubAuthSync(true);

  const width = 980;
  const height = 760;
  const left = Math.max(
    0,
    Math.round(window.screenX + (window.outerWidth - width) / 2)
  );
  const top = Math.max(
    0,
    Math.round(window.screenY + (window.outerHeight - height) / 2)
  );

  const popup = window.open(
    installUrl,
    GITHUB_INSTALL_POPUP_NAME,
    `width=${width},height=${height},left=${left},top=${top},noopener=no,noreferrer=no`
  );

  if (!popup) {
    window.location.href = installUrl;
  }
}
