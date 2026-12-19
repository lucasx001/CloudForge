const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const INSTRUCTION_BASENAMES = new Set([
  "agents.md",
  "agents.override.md",
  "claude.md",
  "claude.local.md",
]);

/**
 * Normalize a repository-relative POSIX path.
 * Converts backslashes, strips leading `./`, resolves internal `.`/`..`,
 * and returns `null` for empty paths, absolute paths, Windows drive letters,
 * or paths that escape above the repository root.
 */
export function normalizeRepoRelPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (WINDOWS_DRIVE_RE.test(trimmed)) return null;

  const unified = trimmed.replace(/\\/g, "/");
  if (unified.startsWith("/")) return null;

  const segments = unified.split("/");
  const stack: string[] = [];

  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }

  if (stack.length === 0) return null;
  return stack.join("/");
}

/**
 * Return the POSIX parent directory of a relative path, or `""` for root files.
 */
export function dirnamePosix(relPath: string): string {
  const unified = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = unified.lastIndexOf("/");
  if (idx <= 0) return "";
  return unified.slice(0, idx);
}

/**
 * Return the POSIX basename (final segment) of a relative path.
 */
export function basenamePosix(relPath: string): string {
  const unified = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = unified.lastIndexOf("/");
  return idx === -1 ? unified : unified.slice(idx + 1);
}

/**
 * Join POSIX path segments and normalize redundant slashes / `.` / `..`.
 * Pure string helper; does not enforce repo root boundaries on its own.
 */
export function joinPosix(...parts: string[]): string {
  const stack: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const segments = part.replace(/\\/g, "/").split("/");
    for (const seg of segments) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (stack.length > 0 && stack[stack.length - 1] !== "..") {
          stack.pop();
        } else {
          stack.push("..");
        }
        continue;
      }
      stack.push(seg);
    }
  }
  return stack.join("/");
}

/**
 * Resolve a relative target path (e.g. from `@import` or a markdown link)
 * relative to `baseFileRelPath`. Returns `null` if the target is absolute,
 * uses a drive letter, or escapes outside the repository root.
 */
export function resolveRelativeFromFile(
  baseFileRelPath: string,
  targetRelPath: string,
): string | null {
  const baseNorm = normalizeRepoRelPath(baseFileRelPath);
  if (!baseNorm) return null;

  const trimmedTarget = targetRelPath.trim();
  if (!trimmedTarget) return null;
  if (WINDOWS_DRIVE_RE.test(trimmedTarget)) return null;

  const targetUnified = trimmedTarget.replace(/\\/g, "/");
  if (targetUnified.startsWith("/")) return null;

  const baseDir = dirnamePosix(baseNorm);
  const combined = baseDir ? `${baseDir}/${targetUnified}` : targetUnified;
  return normalizeRepoRelPath(combined);
}

/**
 * Resolve `childRelPath` strictly inside `dirRelPath`.
 * Returns `null` if `childRelPath` is empty, absolute, contains a drive letter,
 * or escapes outside `dirRelPath` (including pointing to `dirRelPath` itself).
 */
export function resolvePathInsideDir(
  dirRelPath: string,
  childRelPath: string,
): string | null {
  const trimmedChild = childRelPath.trim();
  if (!trimmedChild) return null;
  if (WINDOWS_DRIVE_RE.test(trimmedChild)) return null;

  const childUnified = trimmedChild.replace(/\\/g, "/");
  if (childUnified.startsWith("/")) return null;

  const trimmedDir = dirRelPath.trim().replace(/\\/g, "/");
  const isRoot = trimmedDir === "" || trimmedDir === ".";
  const dirNorm = isRoot ? "" : normalizeRepoRelPath(trimmedDir);
  if (!isRoot && !dirNorm) return null;

  const resolved = dirNorm
    ? normalizeRepoRelPath(`${dirNorm}/${childUnified}`)
    : normalizeRepoRelPath(childUnified);
  if (!resolved) return null;

  if (!isRoot && dirNorm && !resolved.startsWith(`${dirNorm}/`)) {
    return null;
  }
  return resolved;
}

/**
 * Detect whether a repository-relative path points to an instruction file,
 * path-scoped rule, or skill definition whose modification should mark
 * the cached `RepoContextIndex` as stale.
 */
export function isInstructionOrSkillPath(relPath: string): boolean {
  const norm = normalizeRepoRelPath(relPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const base = basenamePosix(lower);

  if (INSTRUCTION_BASENAMES.has(base)) {
    return true;
  }
  if (
    lower.startsWith(".claude/rules/") &&
    lower.endsWith(".md")
  ) {
    return true;
  }
  if (base === "skill.md" && lower.includes("/")) {
    return true;
  }
  return false;
}

/**
 * POSIX single-quote shell escaping (safe for `sh -c`).
 */
export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
