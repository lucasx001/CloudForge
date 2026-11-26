import { NextResponse } from "next/server";
import { Command, isInterrupted } from "@langchain/langgraph";
import { approvalGraph } from "@/lib/approval-graph";

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      threadId?: string;
      approved?: boolean;
      comment?: string;
    };

    const threadId = body.threadId?.trim();
    if (!threadId || typeof body.approved !== "boolean") {
      return NextResponse.json(
        { error: "缺少 threadId 或 approved 参数" },
        { status: 400 }
      );
    }

    const config = { configurable: { thread_id: threadId } };
    const result = await approvalGraph.invoke(
      new Command({
        resume: {
          approved: body.approved,
          comment: body.comment?.trim() ?? "",
        },
      }),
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
