import { AIMessageChunk } from "@langchain/core/messages";
import { NextResponse } from "next/server";
import {
  extractChunkText,
  extractReasoningText,
  getDeepSeekApiKey,
  resolveDeepSeekModel,
} from "@/lib/chat-graph";
import {
  type PlanSolveCustomEvent,
  planSolveGraph,
} from "@/lib/plan-solve-graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface PlanStreamRequestBody {
  objective?: string;
  threadId?: string;
  model?: string;
}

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

export async function POST(req: Request) {
  let body: PlanStreamRequestBody;
  try {
    body = (await req.json()) as PlanStreamRequestBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const objective = body.objective?.trim();
  if (!objective) {
    return NextResponse.json(
      { error: "objective 不能为空，请在 /plan 后输入要完成的任务" },
      { status: 400 }
    );
  }

  try {
    getDeepSeekApiKey();
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "缺少 DEEPSEEK_API_KEY" },
      { status: 500 }
    );
  }

  const threadId = body.threadId?.trim() || crypto.randomUUID();
  const model = resolveDeepSeekModel(body.model);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (req.signal.aborted) return;
        try {
          controller.enqueue(formatSseEvent(event, data));
        } catch {
          // 流已关闭时忽略写入错误
        }
      };

      try {
        send("meta", { threadId, model, objective });

        const graphStream = await planSolveGraph.stream(
          { objective },
          {
            configurable: {
              thread_id: threadId,
              model,
            },
            streamMode: ["custom", "messages"],
            signal: req.signal,
          }
        );

        let activeStepIndex = 0;

        for await (const [mode, payload] of graphStream) {
          if (req.signal.aborted) break;

          if (mode === "custom") {
            const customEvent = payload as PlanSolveCustomEvent;
            if (customEvent.type === "phase") {
              send("phase", { phase: customEvent.phase });
            } else if (customEvent.type === "plan_ready") {
              send("plan", { steps: customEvent.steps });
            } else if (customEvent.type === "step_start") {
              activeStepIndex = customEvent.index;
              send("step_start", {
                index: customEvent.index,
                total: customEvent.total,
                step: customEvent.step,
              });
            } else if (customEvent.type === "step_done") {
              send("step_done", {
                index: customEvent.index,
                total: customEvent.total,
                step: customEvent.step,
                result: customEvent.result,
              });
            }
            continue;
          }

          if (mode === "messages") {
            const [chunk, metadata] = payload;
            if (!AIMessageChunk.isInstance(chunk)) continue;

            const node =
              metadata && typeof metadata.langgraph_node === "string"
                ? metadata.langgraph_node
                : "";

            const tokenDelta = extractChunkText(chunk);
            const reasoningDelta = extractReasoningText(chunk);

            if (node === "solver") {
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
          }
        }

        if (!req.signal.aborted) {
          send("done", { threadId, model });
        }
      } catch (err) {
        if (!req.signal.aborted && !isAbortError(err)) {
          send("error", {
            message:
              err instanceof Error
                ? err.message
                : "Plan-and-Solve Agent 执行失败",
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
