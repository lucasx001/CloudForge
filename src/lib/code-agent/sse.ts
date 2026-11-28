import { AIMessageChunk } from "@langchain/core/messages";
import type { Command } from "@langchain/langgraph";
import { resolveGitHubToken } from "@/lib/code-agent/github";
import { updateAgentTaskStatus } from "@/lib/db";
import {
  extractChunkText,
  extractReasoningText,
} from "@/lib/llm/deepseek";
import { redactSecrets } from "@/lib/sandbox/types";
import {
  type PublishInterruptPayload,
  type RequestedMode,
  type UnifiedAgentCustomEvent,
  getUnifiedAgentGraph,
} from "@/lib/unified-agent/graph";

function formatSseEvent(event: string, data: unknown): Uint8Array {
  const encoder = new TextEncoder();
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("aborted")
  );
}

interface StreamUnifiedAgentParams {
  req: Request;
  threadId: string;
  model: string;
  githubToken?: string;
  authMode?: "github_app" | "pat" | "public";
  trackTaskInDb?: boolean;
  input:
    | {
        turnInput: string;
        requestedMode: RequestedMode;
        repoUrl?: string;
        baseBranch?: string;
      }
    | Command;
}

export function createUnifiedAgentSseResponse({
  req,
  threadId,
  model,
  githubToken,
  authMode = "public",
  trackTaskInDb = false,
  input,
}: StreamUnifiedAgentParams): Response {
  const effectiveToken = resolveGitHubToken(githubToken);
  const secrets = [
    effectiveToken,
    effectiveToken ? encodeURIComponent(effectiveToken) : undefined,
    process.env.E2B_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.GITHUB_APP_CLIENT_SECRET,
  ];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (req.signal.aborted) return;
        try {
          controller.enqueue(formatSseEvent(event, data));
        } catch {
          // 忽略已关闭流的写入异常
        }
      };

      let interrupted = false;
      let activeStepIndex = 0;
      let isCodeBranch = trackTaskInDb;
      let usage:
        | { inputTokens: number; outputTokens: number; totalTokens: number }
        | undefined;

      try {
        send("meta", { threadId, model, authMode });

        const unifiedGraph = await getUnifiedAgentGraph();
        const graphStream = await unifiedGraph.stream(input as never, {
          configurable: {
            thread_id: threadId,
            model,
            ...(effectiveToken ? { githubToken: effectiveToken } : {}),
          },
          streamMode: ["custom", "messages", "updates"],
          signal: req.signal,
        });

        for await (const [mode, payload] of graphStream) {
          if (req.signal.aborted) break;

          if (mode === "custom") {
            const customEvent = payload as UnifiedAgentCustomEvent;

            if (customEvent.type === "mode_selected") {
              if (customEvent.mode === "code") isCodeBranch = true;
              send("mode_selected", { mode: customEvent.mode });
              continue;
            }

            if (customEvent.type === "plan_ready") {
              send("plan", { steps: customEvent.steps });
              continue;
            }

            if (customEvent.type === "step_start") {
              activeStepIndex = customEvent.index;
              send("step_start", customEvent);
              continue;
            }

            if (customEvent.type === "sandbox_ready") {
              isCodeBranch = true;
              await updateAgentTaskStatus({
                id: threadId,
                status: "running",
                baseBranch: customEvent.baseBranch,
                workBranch: customEvent.workBranch,
                sandboxId: customEvent.sandboxId,
              });
            } else if (customEvent.type === "pr_created") {
              await updateAgentTaskStatus({
                id: threadId,
                status: "pr_created",
                prUrl: customEvent.prUrl,
                prNumber: customEvent.prNumber,
              });
            }

            send(customEvent.type, customEvent);
            continue;
          }

          if (mode === "messages") {
            const [chunk, metadata] = payload;
            if (!AIMessageChunk.isInstance(chunk)) continue;
            const node =
              metadata && typeof metadata.langgraph_node === "string"
                ? metadata.langgraph_node
                : "";

            const tokenDelta = redactSecrets(extractChunkText(chunk), secrets);
            const reasoningDelta = redactSecrets(
              extractReasoningText(chunk),
              secrets
            );

            if (chunk.usage_metadata) {
              usage = {
                inputTokens: chunk.usage_metadata.input_tokens,
                outputTokens: chunk.usage_metadata.output_tokens,
                totalTokens: chunk.usage_metadata.total_tokens,
              };
            }

            if (node === "chat" || node === "code_agent") {
              if (reasoningDelta) send("reasoning", { delta: reasoningDelta });
              if (tokenDelta) send("token", { delta: tokenDelta });
            } else if (node === "solver") {
              if (reasoningDelta) {
                send("step_reasoning", {
                  index: activeStepIndex,
                  delta: reasoningDelta,
                });
              }
              if (tokenDelta) {
                send("step_token", {
                  index: activeStepIndex,
                  delta: tokenDelta,
                });
              }
            } else if (node === "synthesizer") {
              if (reasoningDelta) {
                send("final_reasoning", { delta: reasoningDelta });
              }
              if (tokenDelta) {
                send("final_token", { delta: tokenDelta });
              }
            }
            continue;
          }

          if (mode === "updates" && payload && typeof payload === "object") {
            const record = payload as Record<string, unknown>;
            if (
              "__interrupt__" in record &&
              Array.isArray(record.__interrupt__)
            ) {
              const first = record.__interrupt__[0] as
                | { value?: PublishInterruptPayload }
                | undefined;
              if (first?.value) {
                interrupted = true;
                if (isCodeBranch) {
                  await updateAgentTaskStatus({
                    id: threadId,
                    status: "awaiting_approval",
                  });
                }
                send("interrupt", {
                  threadId,
                  payload: first.value,
                });
              }
            }
          }
        }

        if (!req.signal.aborted) {
          if (isCodeBranch && !interrupted) {
            await updateAgentTaskStatus({
              id: threadId,
              status: "completed",
            });
          }
          send("done", {
            threadId,
            model,
            status: interrupted ? "interrupted" : "completed",
            ...(usage ? { usage } : {}),
          });
        }
      } catch (err) {
        if (!req.signal.aborted && !isAbortError(err)) {
          if (isCodeBranch) {
            await updateAgentTaskStatus({
              id: threadId,
              status: "failed",
            }).catch(() => {});
          }
          const rawMessage =
            err instanceof Error ? err.message : "Agent 执行失败";
          send("error", {
            message: redactSecrets(rawMessage, secrets),
          });
        }
      } finally {
        try {
          controller.close();
        } catch {
          // 忽略重复关闭
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
