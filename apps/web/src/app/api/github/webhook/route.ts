import { NextResponse } from "next/server";
import { finalizeCompletedPrSession } from "@/lib/code-agent/pr-lifecycle";
import {
  deleteInstallationById,
  findAgentTasksByPr,
  updateAgentTaskStatus,
} from "@cloudforge/db";
import { verifyGitHubWebhookSignature } from "@/lib/github-app/client";
import { cleanupRepoSnapshotsForOwner } from "@/lib/sandbox/env-snapshot";


export async function POST(req: Request) {
  const webhookSecret = process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    return NextResponse.json(
      { error: "未配置 GITHUB_APP_WEBHOOK_SECRET" },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const sig = req.headers.get("x-hub-signature-256");
  if (!verifyGitHubWebhookSignature(rawBody, sig, webhookSecret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const event = req.headers.get("x-github-event") ?? "";
  if (event === "ping") {
    return NextResponse.json({ ok: true, pong: true });
  }

  let payload: {
    action?: string;
    installation?: { id?: number; account?: { login?: string } };
    repository?: { full_name?: string };
    pull_request?: {
      number?: number;
      merged?: boolean;
      merged_at?: string | null;
      state?: string;
    };
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (
    event === "installation" &&
    (payload.action === "deleted" || payload.action === "suspend")
  ) {
    if (typeof payload.installation?.id === "number") {
      await deleteInstallationById(payload.installation.id);
    }
    const accountLogin = payload.installation?.account?.login?.trim();
    if (accountLogin) {
      await cleanupRepoSnapshotsForOwner(accountLogin).catch(() => {});
    }
  }

  // PR 合并或关闭即视为会话完成：立即销毁对应 E2B 沙箱并更新会话状态
  if (
    event === "pull_request" &&
    typeof payload.repository?.full_name === "string" &&
    typeof payload.pull_request?.number === "number"
  ) {
    const repoFullName = payload.repository.full_name;
    const prNumber = payload.pull_request.number;
    const matchedTasks = await findAgentTasksByPr(repoFullName, prNumber);

    if (payload.action === "closed") {
      const prState: "merged" | "closed" =
        payload.pull_request.merged || Boolean(payload.pull_request.merged_at)
          ? "merged"
          : "closed";
      await Promise.all(
        matchedTasks.map((task) =>
          finalizeCompletedPrSession({
            task,
            prState,
          })
        )
      );
    } else if (payload.action === "reopened") {
      await Promise.all(
        matchedTasks.map((task) =>
          updateAgentTaskStatus({
            id: task.id,
            status: "pr_open",
          })
        )
      );
    }
  }

  return NextResponse.json({ ok: true, event });
}
