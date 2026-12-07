import { Command } from "@langchain/langgraph";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { createUnifiedAgentUiStreamResponse } from "@/lib/code-agent/ui-stream";
import { getAgentTaskById, updateAgentTaskStatus } from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getDeepSeekApiKey, resolveDeepSeekModel } from "@/lib/llm/deepseek";
import {
  type AgentResumePayload,
  type ClarificationAnswerItem,
  getUnifiedAgentGraph,
} from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface AgentResumeBody {
  threadId?: string;
  action?: AgentResumePayload["action"];
  prTitle?: string;
  prBody?: string;
  feedback?: string;
  answers?: ClarificationAnswerItem[];
  note?: string;
  model?: string;
}

const VALID_ACTIONS = new Set<AgentResumePayload["action"]>([
  "approve_pr",
  "revise",
  "finish",
  "approve_plan",
  "revise_plan",
  "cancel_plan",
  "answer_clarification",
]);

const LLM_RESUMING_ACTIONS = new Set<AgentResumePayload["action"]>([
  "revise",
  "approve_plan",
  "revise_plan",
  "answer_clarification",
]);

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { error: "请先使用 GitHub 登录" },
      { status: 401 }
    );
  }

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

  if (!threadId || !action || !VALID_ACTIONS.has(action)) {
    return NextResponse.json(
      { error: "缺少合法的 threadId 或 resume action" },
      { status: 400 }
    );
  }

  const task = await getAgentTaskById(threadId);
  if (task && task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权操作该会话" }, { status: 403 });
  }

  if (LLM_RESUMING_ACTIONS.has(action)) {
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
  let authMode: "github_app" | "public" = "public";

  if (action !== "finish" && action !== "cancel_plan") {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      const snapshot = await unifiedGraph.getState({
        configurable: { thread_id: threadId },
      });
      const repoUrl =
        typeof snapshot.values?.repoUrl === "string" && snapshot.values.repoUrl
          ? snapshot.values.repoUrl
          : task
            ? `https://github.com/${task.repo_full_name}`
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
      // 签发失败时由下游节点返回清晰提示
    }
  }

  let resumePayload: AgentResumePayload;
  if (action === "answer_clarification") {
    const rawAnswers = Array.isArray(body.answers) ? body.answers : [];
    const answers: ClarificationAnswerItem[] = rawAnswers
      .filter(
        (item): item is ClarificationAnswerItem =>
          Boolean(item) && typeof item.questionId === "string"
      )
      .map((item) => ({
        questionId: item.questionId.trim(),
        selectedKeys: Array.isArray(item.selectedKeys)
          ? item.selectedKeys
              .filter((k): k is string => typeof k === "string" && Boolean(k.trim()))
              .map((k) => k.trim().toUpperCase())
          : [],
        customText:
          typeof item.customText === "string" && item.customText.trim()
            ? item.customText.trim()
            : undefined,
      }));

    resumePayload = {
      action: "answer_clarification",
      answers,
      note: body.note?.trim() || undefined,
    };
  } else if (
    action === "approve_plan" ||
    action === "revise_plan" ||
    action === "cancel_plan"
  ) {
    resumePayload = {
      action,
      feedback: body.feedback?.trim() || undefined,
    };
  } else {
    resumePayload = {
      action,
      prTitle: body.prTitle?.trim() || undefined,
      prBody: body.prBody?.trim() || undefined,
      feedback: body.feedback?.trim() || undefined,
    };
  }

  await updateAgentTaskStatus({
    id: threadId,
    status: "running",
  }).catch(() => {});

  const model = resolveDeepSeekModel(body.model);

  return createUnifiedAgentUiStreamResponse({
    req,
    threadId,
    model,
    githubToken: resolvedToken,
    authMode,
    input: new Command({ resume: resumePayload }),
  });
}
