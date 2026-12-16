import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { loadSessionDetailSnapshot } from "@/lib/server/workbench-data";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const { id } = await context.params;
  const threadId = id?.trim();
  if (!threadId) {
    return NextResponse.json({ error: "缺少会话 ID" }, { status: 400 });
  }

  const url = new URL(req.url);
  const bypassCache = url.searchParams.get("fresh") === "1";

  const result = await loadSessionDetailSnapshot(threadId, auth, {
    bypassCache,
  });

  if (result.kind === "not_found") {
    return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  }
  if (result.kind === "forbidden") {
    return NextResponse.json({ error: "无权访问该会话" }, { status: 403 });
  }

  return NextResponse.json(result.data);
}
