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

export interface RehydratedRepoContextParams {
  index: RepoContextIndex | null;
  rootDigest?: string;
  loadedSkills?: Iterable<string>;
  maxRootChars?: number;
}

/**
 * Build a compact, deterministic repo-context reminder block for rehydration
 * right after context compaction. Preserves root conventions, available skills,
 * and previously loaded skill names without re-injecting bulky historical turns.
 */
export function formatRehydratedRepoContextMessage(
  params: RehydratedRepoContextParams,
): string {
  const { index, rootDigest, loadedSkills, maxRootChars = 12_000 } = params;
  if (!index && !rootDigest?.trim()) return "";

  const sections: string[] = [];

  if (rootDigest && rootDigest.trim()) {
    const trimmed = rootDigest.trim();
    const capped =
      trimmed.length > maxRootChars
        ? `${trimmed.slice(0, maxRootChars)}\n\n...（已截断，完整规范请用 read_file 读取对应根文档）`
        : trimmed;
    sections.push(`## 仓库根级规范（压缩后重注水）\n${capped}`);
  } else if (index && index.rootInstructions.length > 0) {
    const paths = index.rootInstructions.map((d) => `- \`${d.path}\``).join("\n");
    sections.push(
      `## 仓库根级规范文件\n如需核对详细约定，请用 \`read_file\` 查阅：\n${paths}`,
    );
  }

  const loadedList = loadedSkills
    ? Array.from(new Set(Array.from(loadedSkills).filter(Boolean)))
    : [];
  if (loadedList.length > 0) {
    sections.push(
      `## 此前已加载的 Skills\n以下 Skill 在压缩前曾加载过，若当前任务仍依赖其细分规则，请再次调用 \`load_skill\` 查阅：\n${loadedList.map((s) => `- \`${s}\``).join("\n")}`,
    );
  }

  if (index && index.skills.length > 0) {
    const skillLines = index.skills.map((skill) => {
      const desc = skill.description?.trim()
        ? ` — ${skill.description.trim().slice(0, 120)}`
        : "";
      return `- \`${skill.name}\`${desc}`;
    });
    sections.push(`## 可用仓库 Skills 目录\n${skillLines.join("\n")}`);
  }

  if (
    index &&
    (index.nestedInstructions.length > 0 || index.pathScopedRules.length > 0)
  ) {
    sections.push(
      "## 子目录规范与路径级规则\n压缩已重置路径注入状态；后续调用 `read_file` / `edit_file` / `write_file` 访问对应目录时，系统会自动重新注入匹配的子目录规范与 `.claude/rules`。",
    );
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
