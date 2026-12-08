"use client";

import { ApiClient } from "@trigger.dev/core/v3";
import type { ChatTransport, UIMessageChunk } from "ai";
import {
  AGENT_UI_STREAM_KEY,
  type CloudForgeUIMessage,
  type CloudForgeUIMessageChunk,
} from "@/lib/chat/types";

export interface ActiveTriggerRunHandle {
  runId: string;
  publicAccessToken: string;
  apiUrl: string;
  status?: string;
}

interface TriggerDispatchResponse {
  threadId: string;
  runId: string;
  publicAccessToken: string;
  apiUrl: string;
  error?: string;
  activeRunId?: string;
  code?: "PR_MERGED" | "PR_CLOSED";
  prState?: "open" | "merged" | "closed";
  prUrl?: string | null;
  prNumber?: number | null;
}

export interface TriggerChatTransportOptions {
  onRunStarted?: (info: { threadId: string; runId: string }) => void;
  onRunStatusChange?: (info: {
    threadId: string;
    runId: string;
    status: string;
  }) => void;
  onRunClosed?: (info: { threadId: string; runId: string }) => void;
  onPrBlocked?: (info: {
    threadId: string;
    code: "PR_MERGED" | "PR_CLOSED";
    prUrl: string | null;
    prNumber: number | null;
    message: string;
  }) => void;
}

// Trigger.dev Realtime Streams v2 要求 Timeout-Seconds <= 600（它是单次 chunk 间隔空闲超时，不是总任务时长）
const STREAM_TIMEOUT_SECONDS = 540;
const IDLE_RECONNECT_THRESHOLD_MS = (STREAM_TIMEOUT_SECONDS - 15) * 1000;
const MAX_IDLE_RECONNECTS = 4;
const TERMINAL_DRAIN_GRACE_MS = 700;

function isAbortLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("aborted")
  );
}

/**
 * 基于 Trigger.dev Realtime Streams v2 的 AI SDK v7 ChatTransport：
 * - `sendMessages` 仅向 Vercel 发起 <500ms 轻量派发请求拿到 `{ runId, publicAccessToken }`
 * - 随后浏览器通过 `ApiClient.fetchStream()` 直连 Trigger.dev S2 实时流，彻底绕开 Vercel 300s 超时
 * - 并行监听 `subscribeToRun()` 兜底捕获 Worker 冷启动失败、外部取消或超时终态
 * - 设置 `resumeStreamIsReplay = true`，无缝对接 `useChat().resumeStream()` 实现页面刷新/切换会话自动重连
 */
export class TriggerChatTransport
  implements ChatTransport<CloudForgeUIMessage>
{
  readonly resumeStreamIsReplay = true;

  private readonly options: TriggerChatTransportOptions;
  private readonly activeRuns = new Map<string, ActiveTriggerRunHandle>();

  constructor(options: TriggerChatTransportOptions = {}) {
    this.options = options;
  }

  setReconnectRun(
    threadId: string,
    handle: ActiveTriggerRunHandle | null
  ): void {
    if (handle) {
      this.activeRuns.set(threadId, handle);
    } else {
      this.activeRuns.delete(threadId);
    }
  }

  getActiveRunId(threadId: string): string | null {
    return this.activeRuns.get(threadId)?.runId ?? null;
  }

  async sendMessages({
    body,
    abortSignal,
  }: Parameters<ChatTransport<CloudForgeUIMessage>["sendMessages"]>[0]): Promise<
    ReadableStream<UIMessageChunk>
  > {
    const payload = (body ?? {}) as Record<string, unknown>;
    const isResume = payload.requestType === "resume";
    const { requestType: _requestType, ...requestBody } = payload;
    const endpoint = isResume ? "/api/agent/resume" : "/api/agent/stream";

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: abortSignal,
    });

    const data = (await res
      .json()
      .catch(() => ({}))) as Partial<TriggerDispatchResponse>;

    if (!res.ok) {
      if (data.code === "PR_MERGED" || data.code === "PR_CLOSED") {
        const blockedThreadId =
          data.threadId ||
          (typeof requestBody.threadId === "string"
            ? requestBody.threadId
            : "");
        this.options.onPrBlocked?.({
          threadId: blockedThreadId,
          code: data.code,
          prUrl: data.prUrl ?? null,
          prNumber: data.prNumber ?? null,
          message:
            data.error ||
            (data.code === "PR_MERGED"
              ? "PR 已合并，禁止继续修改"
              : "PR 已关闭，请先 Reopen PR"),
        });
      }
      throw new Error(data.error || `触发云端任务失败 (HTTP ${res.status})`);
    }

    if (!data.runId || !data.publicAccessToken) {
      throw new Error("服务端未返回合法的 Trigger.dev Run 凭证");
    }

    const threadId =
      data.threadId ||
      (typeof requestBody.threadId === "string" ? requestBody.threadId : "");
    const handle: ActiveTriggerRunHandle = {
      runId: data.runId,
      publicAccessToken: data.publicAccessToken,
      apiUrl: data.apiUrl || "https://api.trigger.dev",
    };

    if (threadId) {
      this.activeRuns.set(threadId, handle);
    }
    this.options.onRunStarted?.({ threadId, runId: handle.runId });

    return this.openRunStream({
      threadId,
      handle,
      abortSignal,
    }) as ReadableStream<UIMessageChunk>;
  }

  async reconnectToStream({
    chatId,
    body,
    abortSignal,
  }: Parameters<
    ChatTransport<CloudForgeUIMessage>["reconnectToStream"]
  >[0]): Promise<ReadableStream<UIMessageChunk> | null> {
    const bodyRecord = (body ?? {}) as Record<string, unknown>;
    const threadId =
      typeof bodyRecord.threadId === "string" && bodyRecord.threadId.trim()
        ? bodyRecord.threadId.trim()
        : chatId;

    const handle = this.activeRuns.get(threadId);
    if (!handle) {
      return null;
    }

    this.options.onRunStarted?.({ threadId, runId: handle.runId });

    return this.openRunStream({
      threadId,
      handle,
      abortSignal,
    }) as ReadableStream<UIMessageChunk>;
  }

  private openRunStream(params: {
    threadId: string;
    handle: ActiveTriggerRunHandle;
    abortSignal?: AbortSignal;
  }): ReadableStream<CloudForgeUIMessageChunk> {
    const { threadId, handle, abortSignal } = params;
    const innerAbort = new AbortController();

    const onOuterAbort = () => {
      innerAbort.abort();
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        innerAbort.abort();
      } else {
        abortSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }

    const cleanupListeners = () => {
      if (abortSignal) {
        abortSignal.removeEventListener("abort", onOuterAbort);
      }
    };

    return new ReadableStream<CloudForgeUIMessageChunk>({
      start: (controller) => {
        let closed = false;
        let sawTerminalChunk = false;
        let isRunTerminal = false;
        let drainTimer: ReturnType<typeof setTimeout> | null = null;

        const clearDrainTimer = () => {
          if (drainTimer !== null) {
            clearTimeout(drainTimer);
            drainTimer = null;
          }
        };

        const finalize = (terminalErrText?: string) => {
          if (closed) return;
          closed = true;
          clearDrainTimer();
          cleanupListeners();

          if (
            terminalErrText &&
            !sawTerminalChunk &&
            !innerAbort.signal.aborted
          ) {
            try {
              controller.enqueue({
                type: "error",
                errorText: terminalErrText,
              });
            } catch {
              // ignore closed controller
            }
          }

          if (!innerAbort.signal.aborted) {
            innerAbort.abort();
          }

          if (this.activeRuns.get(threadId)?.runId === handle.runId) {
            this.activeRuns.delete(threadId);
          }
          this.options.onRunClosed?.({ threadId, runId: handle.runId });

          try {
            controller.close();
          } catch {
            // ignore double close
          }
        };

        const client = new ApiClient(handle.apiUrl, handle.publicAccessToken);

        // 1. 消费 Trigger.dev Realtime Stream v2（自动支持从 index 0 重放、断线重连与超长空闲续连）
        const runStreamPump = async () => {
          let lastEventId: string | undefined;
          let idleReconnectCount = 0;

          try {
            while (!closed && !innerAbort.signal.aborted) {
              let lastActivityAt = Date.now();
              const stream = await client.fetchStream<CloudForgeUIMessageChunk>(
                handle.runId,
                AGENT_UI_STREAM_KEY,
                {
                  signal: innerAbort.signal,
                  timeoutInSeconds: STREAM_TIMEOUT_SECONDS,
                  ...(lastEventId
                    ? { lastEventId }
                    : { from: "beginning" as const }),
                  onPart: (part) => {
                    if (part.id) {
                      lastEventId = part.id;
                    }
                  },
                }
              );

              for await (const chunk of stream) {
                if (closed || innerAbort.signal.aborted) break;
                lastActivityAt = Date.now();
                if (chunk.type === "finish" || chunk.type === "error") {
                  sawTerminalChunk = true;
                }
                controller.enqueue(chunk);
              }

              const idleDurationMs = Date.now() - lastActivityAt;
              const likelyIdleTimeout =
                idleDurationMs >= IDLE_RECONNECT_THRESHOLD_MS;

              if (
                likelyIdleTimeout &&
                !sawTerminalChunk &&
                !isRunTerminal &&
                !closed &&
                !innerAbort.signal.aborted &&
                idleReconnectCount < MAX_IDLE_RECONNECTS
              ) {
                idleReconnectCount += 1;
                continue;
              }
              break;
            }
            finalize();
          } catch (err) {
            if (closed || innerAbort.signal.aborted || isAbortLikeError(err)) {
              finalize();
              return;
            }
            finalize(
              err instanceof Error
                ? `实时流连接异常：${err.message}`
                : "实时流连接异常"
            );
          }
        };

        // 2. 并行订阅 Run 状态：用于冷启动提示，以及在流尚未产生时捕获崩溃/取消/超时终态
        const runLifecycleWatcher = async () => {
          try {
            const subscription = client.subscribeToRun(handle.runId, {
              signal: innerAbort.signal,
              closeOnComplete: true,
            });

            for await (const run of subscription) {
              if (closed || innerAbort.signal.aborted) break;
              const status = String(run.status ?? "");
              this.options.onRunStatusChange?.({
                threadId,
                runId: handle.runId,
                status,
              });

              const isTerminal =
                run.isCompleted ||
                run.isFailed ||
                run.isCancelled ||
                Boolean(run.finishedAt);

              if (isTerminal) {
                isRunTerminal = true;
                const errText = run.isFailed
                  ? run.error?.message || "云端后台任务执行失败"
                  : undefined;

                if (sawTerminalChunk) {
                  finalize();
                } else {
                  clearDrainTimer();
                  drainTimer = setTimeout(() => {
                    finalize(errText);
                  }, TERMINAL_DRAIN_GRACE_MS);
                }
                break;
              }
            }
          } catch {
            // 生命周期监听为兜底通道，主消费链路以 fetchStream 为准
          }
        };

        void runStreamPump();
        void runLifecycleWatcher();
      },
      cancel: () => {
        cleanupListeners();
        innerAbort.abort();
      },
    });
  }
}
