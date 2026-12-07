import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { listRecentAgentTasks } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ tasks: [] });
  }

  const tasks = await listRecentAgentTasks(auth.user.id, 30);

  return NextResponse.json({
    tasks: tasks.map((t) => ({
      id: t.id,
      repoFullName: t.repo_full_name,
      baseBranch: t.base_branch,
      workBranch: t.work_branch,
      sandboxId: t.sandbox_id,
      taskPrompt: t.task_prompt,
      status: t.status,
      prUrl: t.pr_url,
      prNumber: t.pr_number,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    })),
  });
}
