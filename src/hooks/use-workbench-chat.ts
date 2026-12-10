"use client";

import { useChat } from "@ai-sdk/react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { CloudForgeUIMessage } from "@/lib/chat/types";
import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type {
  AgentInterruptPayload,
  ClarificationAnswerItem,
} from "@/lib/unified-agent/graph";
import { parseSlashCommand } from "@/lib/workbench/commands";
import { formatChatError } from "@/lib/workbench/errors";
import {
  type ActiveTriggerRunHandle,
  TriggerChatTransport,
} from "@/lib/workbench/trigger-chat-transport";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

export type PublishResumeAction = "approve_pr" | "revise" | "finish";
export type PlanReviewResumeAction =
  | "approve_plan"
  | "revise_plan"
  | "cancel_plan";

interface SessionStreamEvent {
  type: "created" | "status" | "ready" | "error";
  session?: SessionItem;
  phase?: "creating_sandbox" | "cloning";
  sandboxId?: string;
  message?: string;
  sandboxMeta?: SandboxMeta;
  error?: string;
}

interface SessionDetailResponse {
  session: SessionItem;
  messages: CloudForgeUIMessage[];
  changedFiles: ChangedFileEntry[];
  diff: string;
  pendingInterrupt: AgentInterruptPayload | null;
  sandboxMeta: SandboxMeta | null;
  activeRun: ActiveTriggerRunHandle | null;
  prState?: GitHubPullRequestState | null;
}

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
    lines.push(`${i + 1}. ${q.question} → ${parts.join("（补充：")}${ans.selectedKeys.length > 0 && ans.customText?.trim() ? "）" : ""}`);
  }

  if (note?.trim()) {
    lines.push(`补充说明：${note.trim()}`);
  }

  return lines.join("\n");
}

/**
 * 封装 AI SDK `useChat` 传输层、会话创建/E2B 沙箱预初始化、会话切换与删除销毁：
 * - 不直接订阅 Zustand 响应式状态，仅在回调中按需 `storeApi.getState()`（rerender-defer-reads）
 * - 通过 ref 保持回调引用稳定，避免流式状态变化导致子组件无效重渲染（advanced-use-latest）
 */
export function useWorkbenchChat() {
  const storeApi = useWorkbenchStoreApi();
  const isDetachingStreamRef = useRef(false);
  // 记录当前绑定到 useChat 流的会话 ID，防止切换会话瞬间残留 chunk 污染目标会话 UI
  const activeStreamThreadIdRef = useRef<string | null>(null);
  // 记录「流式途中切走 / 后台仍在跑」的会话：切回且后台已完成时必须以服务端 checkpoint 为准，禁止被半成品缓存覆盖
  const incompleteCacheSessionsRef = useRef<Set<string>>(new Set());

  const transport = useMemo(
    () =>
      new TriggerChatTransport({
        onRunStarted: ({ threadId, runId }) => {
          const store = storeApi.getState();
          if (threadId) {
            incompleteCacheSessionsRef.current.add(threadId);
            store.patchLocalSession(threadId, {
              status: "running",
              activeRunId: runId,
              updatedAt: Date.now(),
            });
          }
          if (store.threadId === threadId) {
            store.setActiveRunId(runId);
          }
        },
        onRunStatusChange: ({ threadId, status: runStatus }) => {
          const store = storeApi.getState();
          if (store.threadId !== threadId) return;
          if (
            runStatus === "QUEUED" ||
            runStatus === "PENDING_VERSION" ||
            runStatus === "DEQUEUED"
          ) {
            store.setPhaseBanner(
              "云端任务已入队，正在启动 Trigger.dev Worker..."
            );
          }
        },
        onRunClosed: ({ threadId, runId }) => {
          const store = storeApi.getState();
          if (store.threadId === threadId && store.activeRunId === runId) {
            store.setActiveRunId(null);
          }
        },
        onPrBlocked: ({ threadId, code, prUrl, prNumber, message }) => {
          const store = storeApi.getState();
          const nextStatus = code === "PR_MERGED" ? "pr_merged" : "pr_closed";
          const nextPrState = code === "PR_MERGED" ? "merged" : "closed";

          if (threadId) {
            store.patchLocalSession(threadId, {
              status: nextStatus,
              prState: nextPrState,
              sandboxId: null,
              activeRunId: null,
              ...(prUrl ? { prUrl } : {}),
              ...(prNumber ? { prNumber } : {}),
            });
          }

          if (store.threadId === threadId) {
            store.setSandboxMeta(null);
            store.setActivePrInfo({
              prUrl: prUrl ?? store.activePrUrl,
              prNumber: prNumber ?? store.activePrNumber,
              prState: nextPrState,
            });
            store.setPhaseBanner(message);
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
    [storeApi]
  );

  // 按会话缓存前端富文本消息（保留 data-plan / data-plan-doc / reasoning 等流式富结构）
  const messagesCacheRef = useRef<Map<string, CloudForgeUIMessage[]>>(
    new Map()
  );
  const initControllersRef = useRef<Map<string, AbortController>>(new Map());
  const activeSelectReqRef = useRef(0);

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
    transport,
    throttle: 50,
    onData: (part) => {
      if (isDetachingStreamRef.current) return;
      const store = storeApi.getState();
      const streamThreadId = activeStreamThreadIdRef.current;

      if (part.type === "data-meta") {
        if (
          part.data.threadId &&
          store.threadId &&
          part.data.threadId !== store.threadId
        ) {
          return;
        }
        store.applyMeta(part.data);
        return;
      }

      if (streamThreadId && store.threadId !== streamThreadId) {
        return;
      }

      if (part.type === "data-turn-mode") {
        store.applyTurnMode(part.data.mode);
        return;
      }

      if (part.type === "data-status") {
        if (part.data.message) {
          store.setPhaseBanner(part.data.message);
        }
        return;
      }

      if (part.type === "data-sandbox") {
        store.setSandboxMeta(part.data);
        if (store.threadId) {
          store.patchLocalSession(store.threadId, {
            sandboxId: part.data.sandboxId,
            baseBranch: part.data.baseBranch,
            workBranch: part.data.workBranch,
          });
        }
        return;
      }

      if (part.type === "data-diff") {
        store.applyDiff(part.data.changedFiles ?? [], part.data.diff ?? "");
        return;
      }

      if (part.type === "data-interrupt") {
        store.applyInterrupt(part.data.payload);
        void store.loadSessions();
        return;
      }

      if (part.type === "data-plan-doc") {
        if (store.previewPlanDoc) {
          store.openPlanDocPreview(part.data);
        }
        return;
      }

      if (part.type === "data-pr") {
        store.setActivePrInfo({
          prUrl: part.data.prUrl,
          prNumber: part.data.prNumber,
          prState: "open",
        });
        if (store.threadId) {
          store.patchLocalSession(store.threadId, {
            status: "pr_open",
            prUrl: part.data.prUrl,
            prNumber: part.data.prNumber,
            prState: "open",
          });
        }
        void store.loadSessions();
      }
    },
    onFinish: ({ isAbort, isError }) => {
      if (isDetachingStreamRef.current) {
        isDetachingStreamRef.current = false;
        return;
      }
      const store = storeApi.getState();
      const finishedThreadId = activeStreamThreadIdRef.current ?? store.threadId;
      activeStreamThreadIdRef.current = null;

      if (!isAbort && !isError && finishedThreadId) {
        incompleteCacheSessionsRef.current.delete(finishedThreadId);
        if (store.threadId === finishedThreadId) {
          messagesCacheRef.current.set(finishedThreadId, messagesRef.current);
        }
      }

      if (!finishedThreadId || store.threadId === finishedThreadId) {
        store.finishTurn({ isAbort, isError });
      }
      void store.loadSessions();
    },
    onError: (err) => {
      if (isDetachingStreamRef.current) {
        isDetachingStreamRef.current = false;
        return;
      }
      const store = storeApi.getState();
      const erroredThreadId = activeStreamThreadIdRef.current ?? store.threadId;
      activeStreamThreadIdRef.current = null;
      if (!erroredThreadId || store.threadId === erroredThreadId) {
        store.setActiveTurnMode(null);
        store.setActiveRunId(null);
        store.setPhaseBanner(`执行出错：${formatChatError(err)}`);
      }
      void store.loadSessions();
    },
  });

  const running = status === "submitted" || status === "streaming";
  const runningRef = useRef(running);
  runningRef.current = running;

  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // 当存在「非当前视图」的后台运行中会话时，轻度轮询列表以实时更新左侧状态徽章（运行中 → 待审批/已完成）
  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const hasBackgroundRunningSession = () => {
      const state = storeApi.getState();
      return state.sessions.some(
        (s) =>
          s.id !== state.threadId &&
          (s.status === "running" || Boolean(s.activeRunId))
      );
    };

    const syncPolling = () => {
      const shouldPoll = hasBackgroundRunningSession();
      if (shouldPoll && pollTimer === null) {
        pollTimer = setInterval(() => {
          if (document.visibilityState !== "visible") return;
          if (!hasBackgroundRunningSession()) {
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
        hasBackgroundRunningSession()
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

  const cacheCurrentMessages = useCallback(() => {
    const currentId = storeApi.getState().threadId;
    if (currentId) {
      messagesCacheRef.current.set(currentId, messagesRef.current);
    }
  }, [storeApi]);

  const createSession = useCallback(
    async (repo: AuthorizedRepository, customBaseBranch?: string) => {
      const store = storeApi.getState();
      cacheCurrentMessages();
      if (runningRef.current) {
        // 切换/新建会话仅断开前端实时流订阅，不取消原会话在 Trigger.dev 的后台执行
        if (store.threadId) {
          incompleteCacheSessionsRef.current.add(store.threadId);
        }
        activeStreamThreadIdRef.current = null;
        isDetachingStreamRef.current = true;
        await stop();
        isDetachingStreamRef.current = false;
      }

      const threadId = crypto.randomUUID();
      const shortId =
        threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
      const baseBranch = customBaseBranch?.trim() || repo.defaultBranch;
      const now = Date.now();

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

      store.setNewSessionDialogOpen(false);
      clearError();
      setMessages([]);
      messagesCacheRef.current.set(threadId, []);
      store.activateNewSession(
        optimisticSession,
        `正在为 ${repo.fullName} 分配 E2B Firecracker 云端沙箱...`
      );

      const controller = new AbortController();
      initControllersRef.current.set(threadId, controller);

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
          const isActive = latest.threadId === threadId;

          if (ev.type === "created" && ev.session) {
            latest.upsertLocalSession(ev.session);
            return;
          }

          if (ev.type === "status") {
            const nextStatus =
              ev.phase === "cloning" ? "cloning" : "initializing";
            latest.patchLocalSession(threadId, {
              status: nextStatus,
              ...(ev.sandboxId ? { sandboxId: ev.sandboxId } : {}),
              updatedAt: Date.now(),
            });
            if (isActive && ev.message) {
              latest.setSessionInitState(nextStatus, ev.message);
            }
            return;
          }

          if (ev.type === "ready" && ev.session) {
            latest.upsertLocalSession(ev.session);
            if (isActive) {
              if (ev.sandboxMeta) {
                latest.setSandboxMeta(ev.sandboxMeta);
              }
              latest.setSessionInitState(
                "ready",
                `E2B 沙箱已就绪（${ev.session.repoFullName} · ${ev.session.workBranch ?? ""}），可直接提问、使用 /plan 规划或改代码`
              );
            }
            return;
          }

          if (ev.type === "error") {
            const errMsg = ev.error || "初始化 E2B 云端沙箱失败";
            latest.patchLocalSession(threadId, {
              status: "failed",
              updatedAt: Date.now(),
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
        latest.patchLocalSession(threadId, {
          status: "failed",
          updatedAt: Date.now(),
        });
        if (latest.threadId === threadId) {
          latest.setSessionInitState("error", msg);
        }
      } finally {
        initControllersRef.current.delete(threadId);
      }
    },
    [cacheCurrentMessages, clearError, setMessages, stop, storeApi]
  );

  const selectSession = useCallback(
    async (sessionId: string) => {
      const store = storeApi.getState();
      if (store.threadId === sessionId) {
        store.setSidebarOpen(false);
        return;
      }

      cacheCurrentMessages();
      if (runningRef.current) {
        // 切换会话仅断开当前前端流订阅，不取消旧会话在 Trigger.dev 的后台执行
        if (store.threadId) {
          incompleteCacheSessionsRef.current.add(store.threadId);
        }
        activeStreamThreadIdRef.current = null;
        isDetachingStreamRef.current = true;
        await stop();
        isDetachingStreamRef.current = false;
      }
      clearError();

      const localMeta = store.sessions.find((s) => s.id === sessionId);
      const cachedMessages = messagesCacheRef.current.get(sessionId);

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
        setMessages(cachedMessages ?? []);
      }

      if (
        localMeta &&
        (localMeta.status === "initializing" || localMeta.status === "cloning") &&
        initControllersRef.current.has(sessionId)
      ) {
        return;
      }

      const reqToken = ++activeSelectReqRef.current;
      store.setLoadingSessionDetail(true);

      try {
        // 若用户刚在目标会话发起消息就切走并很快切回，先等待其派发请求落库 active_run_id
        await transport.waitForPendingDispatch(sessionId);
        if (activeSelectReqRef.current !== reqToken) return;

        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(sessionId)}`
        );
        if (!res.ok) return;
        const data = (await res.json()) as SessionDetailResponse;
        if (activeSelectReqRef.current !== reqToken) return;

        const latest = storeApi.getState();
        latest.upsertLocalSession(data.session);
        latest.hydrateActiveSession({
          session: data.session,
          sandboxMeta: data.sandboxMeta,
          changedFiles: data.changedFiles ?? [],
          diffText: data.diff ?? "",
          pendingInterrupt: data.pendingInterrupt ?? null,
        });

        const resolvedPrState = data.prState ?? data.session.prState ?? null;
        if (resolvedPrState === "merged") {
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
          activeStreamThreadIdRef.current = sessionId;
          incompleteCacheSessionsRef.current.add(sessionId);
          messagesCacheRef.current.set(sessionId, data.messages);
          setMessages(data.messages);
          transport.setReconnectRun(sessionId, data.activeRun);
          latest.setActiveRunId(data.activeRun.runId);
          latest.setPhaseBanner(
            "检测到后台任务仍在运行，正在重新连接 Trigger.dev 实时流..."
          );
          void resumeStream({ body: { threadId: sessionId } });
        } else {
          transport.setReconnectRun(sessionId, null);
          const wasIncomplete =
            incompleteCacheSessionsRef.current.has(sessionId);
          incompleteCacheSessionsRef.current.delete(sessionId);

          const existingCache = messagesCacheRef.current.get(sessionId);
          if (
            !wasIncomplete &&
            existingCache &&
            existingCache.length >= data.messages.length
          ) {
            setMessages(existingCache);
          } else {
            messagesCacheRef.current.set(sessionId, data.messages);
            setMessages(data.messages);
          }
        }
      } catch {
        // 忽略读取历史详情失败
      } finally {
        if (activeSelectReqRef.current === reqToken) {
          storeApi.getState().setLoadingSessionDetail(false);
        }
      }
    },
    [
      cacheCurrentMessages,
      clearError,
      resumeStream,
      setMessages,
      stop,
      storeApi,
      transport,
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
      }

      const isActive = store.threadId === sessionId;
      if (isActive && runningRef.current) {
        activeStreamThreadIdRef.current = null;
        isDetachingStreamRef.current = true;
        await stop();
        isDetachingStreamRef.current = false;
      }
      await transport.waitForPendingDispatch(sessionId);
      transport.setReconnectRun(sessionId, null);

      try {
        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(sessionId)}`,
          { method: "DELETE" }
        );
        if (!res.ok && res.status !== 404) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(payload.error || "删除会话失败");
        }

        messagesCacheRef.current.delete(sessionId);
        incompleteCacheSessionsRef.current.delete(sessionId);
        const latest = storeApi.getState();
        latest.removeLocalSession(sessionId);

        if (latest.threadId === sessionId) {
          setMessages([]);
          clearError();
          latest.clearActiveSession();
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
    [clearError, setMessages, stop, storeApi, transport]
  );

  const submitMessage = useCallback(
    async (rawText?: string) => {
      const store = storeApi.getState();
      const raw = (rawText ?? store.inputText).trim();
      if (!raw || runningRef.current) return;

      if (!store.threadId || !store.activeRepoFullName) {
        store.setNewSessionDialogOpen(true);
        store.setLocalHint("请先选择一个已授权的 GitHub 仓库并新建会话。");
        return;
      }

      if (
        store.sessionInitStatus === "initializing" ||
        store.sessionInitStatus === "cloning"
      ) {
        store.setLocalHint(
          "当前会话的 E2B 云端沙箱正在初始化中，请稍候几秒待沙箱就绪后再发送。"
        );
        return;
      }

      if (store.sessionInitStatus === "error") {
        store.setLocalHint(
          "当前会话沙箱初始化失败，请删除该会话后重新新建会话。"
        );
        return;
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
        return;
      }

      if (store.activePrState === "closed") {
        store.setClosedPrDialogOpen(true);
        return;
      }

      if (store.pendingInterrupt) {
        const hint =
          store.pendingInterrupt.kind === "clarification"
            ? "Agent 正在等待你回答上方的澄清问题，请先选择选项并提交。"
            : store.pendingInterrupt.kind === "plan_review"
              ? "implement.md 规划文档正在等待审阅，请先确认实施、提出修改意见或暂不实施。"
              : "当前存在等待审阅的云端代码改动，请先在右侧推送 PR、继续修改或暂不推送。";
        store.setLocalHint(hint);
        return;
      }

      const parsed = parseSlashCommand(raw);
      if (parsed.slashCommand && !parsed.content) {
        store.setLocalHint(
          `请在 /${parsed.slashCommand} 后输入具体的任务目标或需求描述。`
        );
        return;
      }

      clearError();
      activeStreamThreadIdRef.current = store.threadId;
      incompleteCacheSessionsRef.current.add(store.threadId);
      store.prepareStreamTurn(parsed.slashCommand, parsed.content);

      await sendMessage(
        {
          text: parsed.content,
          metadata: {
            ...(parsed.slashCommand
              ? { slashCommand: parsed.slashCommand }
              : {}),
            model: store.activeModel,
          },
        },
        {
          body: {
            requestType: "stream",
            message: parsed.content,
            slashCommand: parsed.slashCommand,
            threadId: store.threadId,
            model: store.activeModel,
            repoUrl: `https://github.com/${store.activeRepoFullName}`,
            baseBranch: store.activeBaseBranch || undefined,
          },
        }
      );
    },
    [clearError, sendMessage, storeApi]
  );

  const resumePublishInterrupt = useCallback(
    async (action: PublishResumeAction) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      if (action === "revise" && !store.reviseFeedback.trim()) return;

      const feedback = store.reviseFeedback.trim();
      const currentThreadId = store.threadId;
      const currentPrTitle = store.prTitle.trim() || undefined;
      const currentModel = store.activeModel;

      clearError();
      activeStreamThreadIdRef.current = currentThreadId;
      incompleteCacheSessionsRef.current.add(currentThreadId);
      store.prepareResumeTurn(action);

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
    [clearError, sendMessage, storeApi]
  );

  const resumePlanReview = useCallback(
    async (action: PlanReviewResumeAction, feedback?: string) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      const trimmedFeedback = feedback?.trim() ?? "";
      if (action === "revise_plan" && !trimmedFeedback) return;

      const currentThreadId = store.threadId;
      const currentModel = store.activeModel;

      clearError();
      activeStreamThreadIdRef.current = currentThreadId;
      incompleteCacheSessionsRef.current.add(currentThreadId);
      store.prepareResumeTurn(action);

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
    [clearError, sendMessage, storeApi]
  );

  const resumeClarification = useCallback(
    async (answers: ClarificationAnswerItem[], note?: string) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      const currentInterrupt = store.pendingInterrupt;
      if (!currentInterrupt || currentInterrupt.kind !== "clarification") {
        return;
      }

      const currentThreadId = store.threadId;
      const currentModel = store.activeModel;
      const displayText = formatClarificationUserDisplay(
        currentInterrupt,
        answers,
        note
      );

      clearError();
      activeStreamThreadIdRef.current = currentThreadId;
      incompleteCacheSessionsRef.current.add(currentThreadId);
      store.prepareResumeTurn("answer_clarification");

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
    [clearError, sendMessage, storeApi]
  );

  const stopGeneration = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = store.threadId;

    activeStreamThreadIdRef.current = null;
    isDetachingStreamRef.current = true;
    await stop();
    isDetachingStreamRef.current = false;

    const pendingHandle = threadId
      ? await transport.waitForPendingDispatch(threadId)
      : null;
    const activeRunId =
      store.activeRunId ??
      pendingHandle?.runId ??
      (threadId ? transport.getActiveRunId(threadId) : null);

    if (threadId) {
      incompleteCacheSessionsRef.current.add(threadId);
      transport.setReconnectRun(threadId, null);
    }

    if (activeRunId) {
      try {
        await fetch(
          `/api/agent/runs/${encodeURIComponent(activeRunId)}/cancel`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ threadId }),
          }
        );
      } catch {
        // 忽略网络异常，由服务端兜底清理
      }
    }

    store.handleStopCleanup();
    if (threadId) {
      store.patchLocalSession(threadId, {
        status: "stopped",
        activeRunId: null,
        updatedAt: Date.now(),
      });
    }
    void store.loadSessions();
  }, [stop, storeApi, transport]);

  const reopenClosedPr = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = store.threadId;
    if (!threadId || store.reopeningPr) return;

    store.setReopeningPr(true);
    store.setPhaseBanner(
      store.activePrNumber
        ? `正在重新打开 PR #${store.activePrNumber} 并分配新的 E2B 云端沙箱...`
        : "正在重新打开 PR 并分配新的 E2B 云端沙箱..."
    );

    try {
      const res = await fetch(
        `/api/agent/sessions/${encodeURIComponent(threadId)}/reopen-pr`,
        { method: "POST" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        code?: "PR_MERGED";
        prState?: GitHubPullRequestState;
        prUrl?: string | null;
        prNumber?: number | null;
        session?: SessionItem;
        sandboxMeta?: SandboxMeta;
        error?: string;
      };

      const latest = storeApi.getState();

      if (!res.ok) {
        if (data.code === "PR_MERGED") {
          latest.setClosedPrDialogOpen(false);
          latest.patchLocalSession(threadId, {
            status: "pr_merged",
            prState: "merged",
            sandboxId: null,
          });
          if (latest.threadId === threadId) {
            latest.setSandboxMeta(null);
            latest.setActivePrInfo({
              prUrl: data.prUrl ?? latest.activePrUrl,
              prNumber: data.prNumber ?? latest.activePrNumber,
              prState: "merged",
            });
            latest.setPhaseBanner(
              data.error || "该 PR 已合并，当前会话已完成，禁止继续修改。"
            );
          }
          latest.pushToast({
            kind: "info",
            position: "top-center",
            durationMs: 6000,
            text:
              data.error ||
              "该 PR 已合并，当前会话已完成并销毁沙箱，禁止继续修改。",
          });
          return;
        }
        throw new Error(data.error || `Reopen PR 失败 (HTTP ${res.status})`);
      }

      if (data.session) {
        latest.upsertLocalSession(data.session);
      }
      if (latest.threadId === threadId) {
        if (data.sandboxMeta) {
          latest.setSandboxMeta(data.sandboxMeta);
        }
        latest.setActivePrInfo({
          prUrl: data.session?.prUrl ?? latest.activePrUrl,
          prNumber: data.session?.prNumber ?? latest.activePrNumber,
          prState: "open",
        });
        latest.setClosedPrDialogOpen(false);
        latest.setSessionInitState(
          "ready",
          data.session?.prNumber
            ? `PR #${data.session.prNumber} 已重新打开，E2B 沙箱已就绪，可继续修改该 PR`
            : "PR 已重新打开，E2B 沙箱已就绪，可继续修改"
        );
      }

      latest.pushToast({
        kind: "success",
        position: "top-center",
        durationMs: 4500,
        text: data.session?.prNumber
          ? `PR #${data.session.prNumber} 已重新打开，已重新分配 E2B 沙箱并检出工作分支。`
          : "PR 已重新打开，新的 E2B 云端沙箱已就绪。",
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
  }, [storeApi]);

  return {
    messages,
    status,
    running,
    error,
    createSession,
    selectSession,
    deleteSession,
    submitMessage,
    resumePublishInterrupt,
    resumePlanReview,
    resumeClarification,
    reopenClosedPr,
    stopGeneration,
  };
}
