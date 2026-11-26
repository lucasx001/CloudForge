import { NextResponse } from "next/server";
import { isInterrupted } from "@langchain/langgraph";
import { approvalGraph } from "@/lib/approval-graph";

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      message?: string;
      threadId?: string;
    };

    const message = body.message?.trim();
    if (!message) {
      return NextResponse.json(
        { error: "message 不能为空" },
        { status: 400 }
      );
    }

    const threadId = body.threadId?.trim() || crypto.randomUUID();
    const config = { configurable: { thread_id: threadId } };

    const result = await approvalGraph.invoke(
      { userMessage: message },
      config
    );

    if (isInterrupted(result)) {
      return NextResponse.json({
        threadId,
        status: "interrupted",
        interrupt: result.__interrupt__[0]?.value ?? null,
      });
    }

    return NextResponse.json({
      threadId,
      status: "completed",
      state: result,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Server error" },
      { status: 500 }
    );
  }
}
