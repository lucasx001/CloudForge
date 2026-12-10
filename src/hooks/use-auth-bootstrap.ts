"use client";

import { useEffect } from "react";
import {
  GITHUB_INSTALL_MESSAGE_TYPE,
  GITHUB_INSTALL_POPUP_NAME,
  type GitHubInstallCompleteMessage,
  consumePendingGitHubAuthSync,
  markPendingGitHubAuthSync,
} from "@/lib/workbench/github-popup";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

// 模块级防重入标记：避免开发模式 StrictMode / 重挂载重复触发启动请求（advanced-init-once）
let didBootstrapAuth = false;

export function useAuthBootstrap(): void {
  const storeApi = useWorkbenchStoreApi();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get("auth_error");
    const installed = params.get("github_installed");
    const requested = params.get("github_requested");

    // 若当前页面是 GitHub 仓库授权弹窗回调落地页，直接通知主窗口刷新并自动关闭弹窗
    if (
      window.opener &&
      !window.opener.closed &&
      window.name === GITHUB_INSTALL_POPUP_NAME &&
      (installed || requested || err)
    ) {
      const payload: GitHubInstallCompleteMessage = err
        ? { type: GITHUB_INSTALL_MESSAGE_TYPE, kind: "error", errorText: err }
        : requested
          ? { type: GITHUB_INSTALL_MESSAGE_TYPE, kind: "requested" }
          : { type: GITHUB_INSTALL_MESSAGE_TYPE, kind: "installed" };

      try {
        window.opener.postMessage(payload, window.location.origin);
      } catch {
        // 忽略跨源通知异常
      }
      window.close();
      return;
    }

    if (!didBootstrapAuth) {
      didBootstrapAuth = true;

      const state = storeApi.getState();
      const { setAuthNotice, loadAuthState, loadAuthorizedRepos } = state;
      let autoOpenNewSession = false;
      const cleanPath = window.location.pathname || "/";

      if (err) {
        setAuthNotice({ kind: "error", text: err });
        window.history.replaceState({}, "", cleanPath);
      } else if (installed) {
        autoOpenNewSession = true;
        setAuthNotice({
          kind: "success",
          text: "GitHub 仓库授权已同步，现在可以选择仓库并新建云端编码会话。",
        });
        window.history.replaceState({}, "", cleanPath);
      } else if (requested) {
        setAuthNotice({
          kind: "success",
          text: "已向组织管理员提交 GitHub App 安装申请，审批通过后点击刷新仓库列表即可使用。",
        });
        window.history.replaceState({}, "", cleanPath);
      }

      const hasOAuthCallbackNotice = Boolean(err || installed || requested);

      if (state.authLoaded && !hasOAuthCallbackNotice) {
        // 服务端 layout.tsx 已在 SSR 阶段完成认证与会话列表注水：
        // 仅在已登录时后台异步拉取外部 GitHub 授权仓库列表，彻底消除首屏请求瀑布
        if (state.authState?.user) {
          void loadAuthorizedRepos();
        }
      } else {
        void loadAuthState({ autoOpenNewSession });
      }
    }

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as Partial<GitHubInstallCompleteMessage> | null;
      if (!data || data.type !== GITHUB_INSTALL_MESSAGE_TYPE) return;

      markPendingGitHubAuthSync(false);
      const { setAuthNotice, loadAuthState } = storeApi.getState();

      if (data.kind === "error") {
        setAuthNotice({
          kind: "error",
          text: data.errorText || "GitHub 仓库授权失败",
        });
        return;
      }

      if (data.kind === "requested") {
        setAuthNotice({
          kind: "success",
          text: "已向组织管理员提交 GitHub App 安装申请，审批通过后刷新即可使用。",
        });
        void loadAuthState();
        return;
      }

      setAuthNotice({
        kind: "success",
        text: "GitHub 仓库授权已同步，现在可以选择仓库并新建云端编码会话。",
      });
      void loadAuthState({ autoOpenNewSession: true });
    };

    const handleWindowFocus = () => {
      if (!consumePendingGitHubAuthSync()) return;
      const state = storeApi.getState();
      if (state.authState?.user) {
        void state.loadAuthState();
      }
    };

    window.addEventListener("message", handleMessage);
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [storeApi]);
}
