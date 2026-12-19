import { HumanMessage } from "@langchain/core/messages";
import { extractMessageText } from "@cloudforge/llm/message-utils";
import { resolveLlmTarget } from "@cloudforge/llm/registry";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import {
  buildFallbackAngularCommitMessage,
  normalizeAngularCommitMessage,
} from "@/lib/workbench/commit-message-format";

const MAX_DIFF_EXCERPT_CHARS = 6_000;
const COMMIT_GEN_TIMEOUT_MS = 10_000;

const COMMIT_MESSAGE_SYSTEM_PROMPT = [
  "You are a senior software engineer who writes Git commit messages strictly following the Angular Commit Message Guidelines.",
  "Output ONLY a single-line commit header in this exact format:",
  "<type>(<scope>): <subject>",
  "(or `<type>: <subject>` when changes span too many unrelated areas).",
  "",
  "Rules:",
  "1. <type> MUST be one of: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert.",
  "2. <scope> is optional, short, lowercase (e.g. workbench, auth, api, diff, deps, ui).",
  "3. <subject> MUST be concise, specific to the actual code changes in the diff, in imperative mood, with NO trailing period.",
  "4. Total header length MUST be <= 72 characters.",
  "5. Output ONLY the single commit message line. No markdown fences, no quotes, no explanation, no prefixes like 'Commit message:'.",
].join("\n");

/**
 * 使用当前配置的 LLM 根据真实 Git Diff 与变更文件生成严格遵循 Angular 规范的 Commit Message。
 * 失败或超时时自动降级到确定性 Angular 兜底文案，绝不阻塞审阅流程。
 */
export async function generateAngularCommitMessage(params: {
  model?: string;
  changedFiles: ChangedFileEntry[];
  diff: string;
  summary?: string;
  turnInput?: string;
  existingPrNumber?: number;
}): Promise<string> {
  const fallback = buildFallbackAngularCommitMessage(params);

  const fileList = params.changedFiles
    .slice(0, 40)
    .map((f) => `${f.status} ${f.path}`)
    .join("\n");
  const diffExcerpt = params.diff.trim().slice(0, MAX_DIFF_EXCERPT_CHARS);

  if (!fileList && !diffExcerpt) {
    return fallback;
  }

  const userContext = [
    params.turnInput?.trim()
      ? `User request:\n${params.turnInput.trim().slice(0, 400)}`
      : "",
    params.summary?.trim()
      ? `Implementation summary:\n${params.summary.trim().slice(0, 600)}`
      : "",
    fileList ? `Changed files:\n${fileList}` : "",
    diffExcerpt ? `Git diff excerpt:\n${diffExcerpt}` : "",
    "",
    "Generate ONE single-line Angular Conventional Commit header describing these changes.",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const { provider, modelId } = resolveLlmTarget(params.model);
    const timeoutPromise = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), COMMIT_GEN_TIMEOUT_MS);
    });

    const llmPromise = provider
      .invoke({
        model: modelId,
        systemPrompt: COMMIT_MESSAGE_SYSTEM_PROMPT,
        messages: [new HumanMessage(userContext)],
        temperature: 0.1,
      })
      .then((msg) => extractMessageText(msg.content));

    const rawText = await Promise.race([llmPromise, timeoutPromise]);
    if (rawText) {
      const normalized = normalizeAngularCommitMessage(rawText);
      if (normalized) {
        return normalized;
      }
    }
  } catch (err) {
    console.warn("[generateAngularCommitMessage] Fallback used:", err);
  }

  return fallback;
}
