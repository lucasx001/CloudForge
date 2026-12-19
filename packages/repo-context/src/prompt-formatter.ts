import type {
  RepoContextIndex,
  RepoContextSummary,
  RepoDiscoveryResult,
} from "./types";

export const REPO_CONTEXT_REMINDER_OPEN =
  '<system-reminder source="cloudforge-repo-context">';
export const REPO_CONTEXT_REMINDER_CLOSE = "</system-reminder>";

const REMINDER_BLOCK_RE =
  /<system-reminder source="cloudforge-repo-context">[\s\S]*?<\/system-reminder>/g;

/**
 * Wrap a repo-context reminder body with CloudForge's stable XML-like delimiter
 * so history sanitizers / UI renderers can strip it cleanly.
 */
export function wrapRepoContextReminder(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  return `${REPO_CONTEXT_REMINDER_OPEN}\n${trimmed}\n${REPO_CONTEXT_REMINDER_CLOSE}`;
}

/**
 * Strip all CloudForge repo-context reminder blocks from text without
 * disturbing surrounding user prose or code content.
 */
export function stripRepoContextReminders(text: string): string {
  if (!text || !text.includes(REPO_CONTEXT_REMINDER_OPEN)) return text;
  return text
    .replace(REMINDER_BLOCK_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Format the initial session/turn repo context reminder message.
 * Returns `""` silently when the repository has zero instructions and zero skills.
 */
export function formatInitialRepoContextMessage(
  discovery: RepoDiscoveryResult,
): string {
  const { index, promptBlock } = discovery;
  const hasAnything =
    index.rootInstructions.length > 0 ||
    index.nestedInstructions.length > 0 ||
    index.pathScopedRules.length > 0 ||
    index.skills.length > 0;
  if (!hasAnything || !promptBlock.trim()) return "";
  return wrapRepoContextReminder(promptBlock);
}

export interface SubagentBriefParams {
  index: RepoContextIndex | null;
  rootDigest?: string;
  parentLoadedSkills?: string[];
  requestedSkills?: string[];
  scopeRules?: Array<{ path: string; content: string }>;
  maxRootChars?: number;
}

/**
 * Build a concise repo-context brief for delegated subagents.
 * Shares root conventions, already-relevant scope rules, and available skill names
 * without duplicating large instruction bodies.
 */
export function formatSubagentRepoContextBrief(
  params: SubagentBriefParams,
): string {
  const {
    index,
    rootDigest,
    parentLoadedSkills = [],
    requestedSkills = [],
    scopeRules = [],
    maxRootChars = 4_000,
  } = params;

  const sections: string[] = [];

  if (rootDigest && rootDigest.trim()) {
    const trimmed = rootDigest.trim();
    const capped =
      trimmed.length > maxRootChars
        ? `${trimmed.slice(0, maxRootChars)}\n\n...（已截断，完整规范请用 read_file 读取对应根文档）`
        : trimmed;
    sections.push(`## 仓库规范摘要\n${capped}`);
  }

  if (scopeRules.length > 0) {
    const ruleLines = scopeRules.map(
      (r) => `### ${r.path}\n${r.content.trim()}`,
    );
    sections.push(`## 当前作用域附加规则\n${ruleLines.join("\n\n")}`);
  }

  if (requestedSkills.length > 0) {
    sections.push(
      `## 本任务建议加载的 Skills\n请优先调用 \`load_skill\` 加载：${requestedSkills.map((s) => `\`${s}\``).join("、")}`,
    );
  }

  if (parentLoadedSkills.length > 0) {
    sections.push(
      `## 父任务已加载的 Skills\n${parentLoadedSkills.map((s) => `- \`${s}\``).join("\n")}`,
    );
  }

  if (index && index.skills.length > 0) {
    const skillNames = index.skills.map((s) => `\`${s.name}\``).join(", ");
    sections.push(`## 可用 Skills 目录\n${skillNames}`);
  }

  if (sections.length === 0) return "";
  return wrapRepoContextReminder(sections.join("\n\n"));
}

/**
 * Convert a `RepoContextIndex` plus runtime loaded/applied sets into a
 * compact frontend-safe summary for streaming and workbench UI display.
 */
export function buildRepoContextSummary(
  index: RepoContextIndex | null,
  loadedSkills?: Iterable<string>,
  appliedNestedPaths?: Iterable<string>,
): RepoContextSummary | null {
  if (!index) return null;

  return {
    rootInstructions: index.rootInstructions.map((doc) => ({
      path: doc.path,
      kind: doc.kind,
      charCount: doc.charCount,
      truncated: doc.truncated,
      importedPaths: [...doc.importedPaths],
    })),
    nestedInstructionCount: index.nestedInstructions.length,
    pathScopedRuleCount: index.pathScopedRules.length,
    skills: index.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      skillFile: skill.skillFile,
      globs: [...skill.globs],
      userInvocable: skill.userInvocable,
    })),
    loadedSkills: loadedSkills ? Array.from(new Set(loadedSkills)) : [],
    appliedNestedPaths: appliedNestedPaths
      ? Array.from(new Set(appliedNestedPaths))
      : [],
  };
}
