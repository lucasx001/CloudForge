import { parseMarkdownFrontmatter } from "./frontmatter";
import {
  basenamePosix,
  normalizeRepoRelPath,
  resolvePathInsideDir,
  shellQuotePosix,
} from "./path-utils";
import type {
  LoadedSkillResult,
  RepoContextAdapter,
  RepoContextIndex,
  RepoSkillMeta,
} from "./types";

const DEFAULT_MAX_SKILL_CHARS = 16_000;
const MAX_SUPPORTING_FILES = 120;

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_/]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Resolve a skill from `index` by exact name, case-insensitive name,
 * normalized slug, directory basename, or relative `SKILL.md` / directory path.
 */
export function resolveSkillByQuery(
  index: RepoContextIndex | null,
  query: string,
): RepoSkillMeta | null {
  if (!index || index.skills.length === 0) return null;
  const trimmed = query.trim().replace(/^\$/, "");
  if (!trimmed) return null;

  // 1. Exact name match
  const exact = index.skills.find((s) => s.name === trimmed);
  if (exact) return exact;

  // 2. Case-insensitive name match
  const lower = trimmed.toLowerCase();
  const ci = index.skills.find((s) => s.name.toLowerCase() === lower);
  if (ci) return ci;

  // 3. Normalized slug match
  const slug = normalizeSlug(trimmed);
  if (slug) {
    const slugMatch = index.skills.find((s) => normalizeSlug(s.name) === slug);
    if (slugMatch) return slugMatch;
  }

  // 4. Directory basename match
  const dirBaseMatch = index.skills.find((s) => {
    const base = basenamePosix(s.skillDir).toLowerCase();
    return base === lower || (slug !== "" && normalizeSlug(base) === slug);
  });
  if (dirBaseMatch) return dirBaseMatch;

  // 5. Relative path match (`SKILL.md` or skill directory)
  const normPath = normalizeRepoRelPath(trimmed);
  if (normPath) {
    const normLower = normPath.toLowerCase();
    const pathMatch = index.skills.find(
      (s) =>
        s.skillFile.toLowerCase() === normLower ||
        s.skillDir.toLowerCase() === normLower ||
        (normLower.endsWith("/skill.md") &&
          s.skillFile.toLowerCase().endsWith(normLower)),
    );
    if (pathMatch) return pathMatch;
  }

  return null;
}

function truncateContent(
  content: string,
  maxChars: number,
  label: string,
): { text: string; truncated: boolean } {
  if (content.length <= maxChars) {
    return { text: content, truncated: false };
  }
  const suffix = `\n\n...（${label} 共 ${content.length} 字符，已截断至前 ${maxChars} 字符；如需查看完整内容请使用 read_file 读取）`;
  return {
    text: content.slice(0, maxChars) + suffix,
    truncated: true,
  };
}

async function listSkillSupportingFiles(
  adapter: RepoContextAdapter,
  skill: RepoSkillMeta,
): Promise<string[]> {
  const prefix = `${skill.skillDir}/`;
  const skillFileLower = skill.skillFile.toLowerCase();

  if (adapter.exec) {
    const quotedDir = shellQuotePosix(skill.skillDir);
    const cmd = `find -L ${quotedDir} -maxdepth 4 -type f 2>/dev/null | head -n ${MAX_SUPPORTING_FILES + 20}`;
    try {
      const res = await adapter.exec(cmd, { timeoutMs: 10_000 });
      if (res.exitCode === 0 && res.stdout.trim()) {
        const files: string[] = [];
        for (const rawLine of res.stdout.split(/\r?\n/)) {
          const norm = normalizeRepoRelPath(rawLine.trim());
          if (!norm) continue;
          if (!norm.startsWith(prefix)) continue;
          if (norm.toLowerCase() === skillFileLower) continue;
          files.push(norm.slice(prefix.length));
          if (files.length >= MAX_SUPPORTING_FILES) break;
        }
        return files.sort();
      }
    } catch {
      // Fall through to walkFiles
    }
  }

  if (adapter.walkFiles) {
    try {
      const all = await adapter.walkFiles({ maxDepth: 8 });
      const files: string[] = [];
      for (const raw of all) {
        const norm = normalizeRepoRelPath(raw);
        if (!norm) continue;
        if (!norm.startsWith(prefix)) continue;
        if (norm.toLowerCase() === skillFileLower) continue;
        files.push(norm.slice(prefix.length));
      }
      files.sort();
      return files.slice(0, MAX_SUPPORTING_FILES);
    } catch {
      // Ignore walk failure
    }
  }

  return [];
}

export interface LoadSkillOptions {
  name: string;
  reference?: string;
  maxChars?: number;
}

/**
 * Progressive skill loader:
 * - Level 2 (no `reference`): loads `SKILL.md` body (frontmatter stripped) and
 *   lists up to 120 supporting files inside the skill directory.
 * - Level 3 (with `reference`): validates the relative path stays strictly inside
 *   `skillDir` (blocks `../` traversal) and reads that reference document.
 */
export async function loadSkillDocument(
  adapter: RepoContextAdapter,
  index: RepoContextIndex | null,
  options: LoadSkillOptions,
): Promise<LoadedSkillResult> {
  const availableSkills = index ? index.skills.map((s) => s.name) : [];
  const maxChars = options.maxChars ?? DEFAULT_MAX_SKILL_CHARS;
  const skill = resolveSkillByQuery(index, options.name);

  if (!skill) {
    const listHint =
      availableSkills.length > 0
        ? `当前可用 Skills：${availableSkills.join(", ")}`
        : "当前仓库未发现任何可用 Skills。";
    return {
      found: false,
      query: options.name,
      error: `未找到名为 "${options.name}" 的 Skill。${listHint}`,
      availableSkills,
    };
  }

  // Level 3: Reference file strictly inside skillDir
  if (options.reference && options.reference.trim()) {
    const refQuery = options.reference.trim();
    const resolved = resolvePathInsideDir(skill.skillDir, refQuery);
    if (!resolved) {
      return {
        found: false,
        query: options.name,
        error: `安全限制：reference 路径 "${refQuery}" 无效或试图越界到 skill 目录 "${skill.skillDir}" 之外。`,
        availableSkills,
      };
    }

    const raw = await adapter.readFile(resolved);
    if (raw === null) {
      return {
        found: false,
        query: options.name,
        error: `在 skill "${skill.name}" 中未找到参考文件 "${refQuery}"（解析路径：${resolved}）。`,
        availableSkills,
      };
    }

    const { text, truncated } = truncateContent(raw, maxChars, resolved);
    return {
      found: true,
      skill,
      mode: "reference",
      path: resolved,
      content: text,
      truncated,
      supportingFiles: [],
    };
  }

  // Level 2: SKILL.md body + supporting file inventory
  const raw = await adapter.readFile(skill.skillFile);
  if (raw === null) {
    return {
      found: false,
      query: options.name,
      error: `无法读取 skill "${skill.name}" 的主文件：${skill.skillFile}。`,
      availableSkills,
    };
  }

  const parsed = parseMarkdownFrontmatter(raw);
  const body = parsed.body.trim() || raw.trim();
  const { text, truncated } = truncateContent(body, maxChars, skill.skillFile);
  const supportingFiles = await listSkillSupportingFiles(adapter, skill);

  return {
    found: true,
    skill,
    mode: "skill",
    path: skill.skillFile,
    content: text,
    truncated,
    supportingFiles,
  };
}
