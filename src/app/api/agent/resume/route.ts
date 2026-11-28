import { Command } from "@langchain/langgraph";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl, resolveGitHubToken } from "@/lib/code-agent/github";
import { createUnifiedAgentSseResponse } from "@/lib/code-agent/sse";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getDeepSeekApiKey, resolveDeepSeekModel } from "@/lib/llm/deepseek";
import {
  type PublishResumePayload,
  getUnifiedAgentGraph,
} from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface AgentResumeBody {
  threadId?: string;
  action?: "approve_pr" | "revise" | "finish";
  prTitle?: string;
  prBody?: string;
  feedback?: string;
  githubToken?: string;
  model?: string;
}

export async function POST(req: Request) {
  let body: AgentResumeBody;
  try {
    body = (await req.json()) as AgentResumeBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const threadId = body.threadId?.trim();
  const action = body.action;

  if (
    !threadId ||
    (action !== "approve_pr" && action !== "revise" && action !== "finish")
  ) {
    return NextResponse.json(
      { error: "缺少合法的 threadId 或 action (approve_pr | revise | finish)" },
      { status: 400 }
    );
  }

  if (action === "revise") {
    try {
      getDeepSeekApiKey();
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "缺少 DEEPSEEK_API_KEY" },
        { status: 500 }
      );
    }
  }

  let resolvedToken: string | undefined;
  let authMode: "github_app" | "pat" | "public" = "public";
  const auth = await getAuthenticatedUser(req);

  if (auth && action === "approve_pr") {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      const snapshot = await unifiedGraph.getState({
        configurable: { thread_id: threadId },
      });
      const repoUrl =
        typeof snapshot.values?.repoUrl === "string"
          ? snapshot.values.repoUrl
          : typeof snapshot.values?.repoFullName === "string"
            ? snapshot.values.repoFullName
            : "";

      if (repoUrl) {
        const parsed = parseGitHubRepoUrl(repoUrl);
        const minted = await mintRepoScopedTokenForUser({
          userId: auth.user.id,
          userAccessToken: auth.userAccessToken,
          owner: parsed.owner,
          repo: parsed.repo,
        });
        if (minted) {
          resolvedToken = minted.token;
          authMode = "github_app";
        }
      }
    } catch {
      // 签发失败时回退 PAT
    }
  }

  if (!resolvedToken) {
    const fallbackPat = resolveGitHubToken(body.githubToken);
    if (fallbackPat) {
      resolvedToken = fallbackPat;
      authMode = "pat";
    }
  }

  const resumePayload: PublishResumePayload = {
    action,
    prTitle: body.prTitle?.trim(),
    prBody: body.prBody?.trim(),
    feedback: body.feedback?.trim(),
  };

  const model = resolveDeepSeekModel(body.model);

  return createUnifiedAgentSseResponse({
    req,
    threadId,
    model,
    githubToken: resolvedToken,
    authMode,
    trackTaskInDb: true,
    input: new Command({ resume: resumePayload }),
  });
}
