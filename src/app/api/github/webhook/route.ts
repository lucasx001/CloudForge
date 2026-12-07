import { NextResponse } from "next/server";
import { deleteInstallationById } from "@/lib/db";
import { verifyGitHubWebhookSignature } from "@/lib/github-app/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
    installation?: { id?: number };
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (
    event === "installation" &&
    (payload.action === "deleted" || payload.action === "suspend") &&
    typeof payload.installation?.id === "number"
  ) {
    await deleteInstallationById(payload.installation.id);
  }

  return NextResponse.json({ ok: true, event });
}
