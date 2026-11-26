import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { NextResponse } from "next/server";
import {
  chatGraph,
  extractChunkText,
  extractReasoningText,
  getDeepSeekApiKey,
  resolveDeepSeekModel,
} from "@/lib/chat-graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ChatStreamRequestBody {
  message?: string;
  threadId?: string;
  model?: string;
  systemPrompt?: string;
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
  let body: ChatStreamRequestBody;
  try {
    body = (await req.json()) as ChatStreamRequestBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const message = body.message?.trim();
  if (!message) {
    return NextResponse.json(
      { error: "message 不能为空" },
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
  const systemPrompt = body.systemPrompt?.trim();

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
        send("meta", { threadId, model });

        const graphStream = await chatGraph.stream(
          {
            messages: [new HumanMessage(message)],
          },
          {
            configurable: {
              thread_id: threadId,
              model,
              ...(systemPrompt ? { systemPrompt } : {}),
            },
            streamMode: "messages",
            signal: req.signal,
          }
        );

        let usage:
          | {
              inputTokens: number;
              outputTokens: number;
              totalTokens: number;
            }
          | undefined;

        for await (const [chunk] of graphStream) {
          if (req.signal.aborted) break;
          if (!AIMessageChunk.isInstance(chunk)) continue;

          const reasoningDelta = extractReasoningText(chunk);
          if (reasoningDelta) {
            send("reasoning", { delta: reasoningDelta });
          }

          const tokenDelta = extractChunkText(chunk);
          if (tokenDelta) {
            send("token", { delta: tokenDelta });
          }

          if (chunk.usage_metadata) {
            usage = {
              inputTokens: chunk.usage_metadata.input_tokens,
              outputTokens: chunk.usage_metadata.output_tokens,
              totalTokens: chunk.usage_metadata.total_tokens,
            };
          }
        }

        if (!req.signal.aborted) {
          send("done", { threadId, model, ...(usage ? { usage } : {}) });
        }
      } catch (err) {
        if (!req.signal.aborted && !isAbortError(err)) {
          send("error", {
            message:
              err instanceof Error ? err.message : "调用 DeepSeek API 失败",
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
