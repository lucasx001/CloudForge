import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DEFAULT_PRUNE_DIRS } from "./discovery";
import { normalizeRepoRelPath } from "./path-utils";
import type { RepoContextAdapter } from "./types";

const SKILL_ROOT_DIRS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".cursor/skills",
];

function isSubPath(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Create a local Node.js / Bun filesystem `RepoContextAdapter` rooted at `rootDir`.
 * Strictly enforces repository-root boundaries on reads/exists/realpath and follows
 * symlinks safely (with cycle protection) inside skill & rule directories.
 */
export function createNodeFsRepoAdapter(rootDir: string): RepoContextAdapter {
  const absRoot = path.resolve(rootDir);
  let resolvedRootPromise: Promise<string> | null = null;

  const getResolvedRoot = (): Promise<string> => {
    if (!resolvedRootPromise) {
      resolvedRootPromise = fs.realpath(absRoot).catch(() => absRoot);
    }
    return resolvedRootPromise;
  };

  const resolveSafeAbs = async (relPath: string): Promise<string | null> => {
    const norm = normalizeRepoRelPath(relPath);
    if (!norm) return null;
    const candidate = path.resolve(absRoot, norm);
    if (!isSubPath(absRoot, candidate)) return null;
    return candidate;
  };

  const readFile = async (relPath: string): Promise<string | null> => {
    const abs = await resolveSafeAbs(relPath);
    if (!abs) return null;
    try {
      const [rootReal, fileReal] = await Promise.all([
        getResolvedRoot(),
        fs.realpath(abs),
      ]);
      // Allow reading symlinks inside skill/rules dirs only if they still resolve
      // safely as a regular file inside the repo root; reject escaping symlinks.
      if (!isSubPath(rootReal, fileReal)) return null;
      const stat = await fs.stat(fileReal);
      if (!stat.isFile()) return null;
      return await fs.readFile(fileReal, "utf8");
    } catch {
      return null;
    }
  };

  const fileExists = async (relPath: string): Promise<boolean> => {
    const abs = await resolveSafeAbs(relPath);
    if (!abs) return false;
    try {
      const [rootReal, fileReal] = await Promise.all([
        getResolvedRoot(),
        fs.realpath(abs),
      ]);
      if (!isSubPath(rootReal, fileReal)) return false;
      const stat = await fs.stat(fileReal);
      return stat.isFile();
    } catch {
      return false;
    }
  };

  const realPath = async (relPath: string): Promise<string | null> => {
    const abs = await resolveSafeAbs(relPath);
    if (!abs) return null;
    try {
      return await fs.realpath(abs);
    } catch {
      return null;
    }
  };

  const walkFiles = async (options?: {
    maxDepth?: number;
    pruneDirs?: string[];
  }): Promise<string[]> => {
    const maxDepth = Math.max(1, options?.maxDepth ?? 8);
    const pruneSet = new Set(
      (options?.pruneDirs ?? DEFAULT_PRUNE_DIRS).map((d) => d.toLowerCase()),
    );
    const rootReal = await getResolvedRoot();
    const skillPrefixes = SKILL_ROOT_DIRS.map((d) => d.toLowerCase());
    const results: string[] = [];
    const seenRel = new Set<string>();

    const shouldFollowDirSymlink = (relDirPosix: string): boolean => {
      const lower = relDirPosix.toLowerCase();
      if (lower === ".claude/rules" || lower.startsWith(".claude/rules/")) {
        return true;
      }
      return skillPrefixes.some(
        (p) => lower === p || lower.startsWith(`${p}/`),
      );
    };

    const visit = async (
      absDir: string,
      relDirPosix: string,
      depth: number,
      ancestors: Set<string>,
    ): Promise<void> => {
      if (depth > maxDepth) return;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }

      const subTasks: Promise<void>[] = [];

      for (const entry of entries) {
        const name = entry.name;
        const relPosix = relDirPosix ? `${relDirPosix}/${name}` : name;
        const absEntry = path.join(absDir, name);

        if (entry.isDirectory()) {
          if (pruneSet.has(name.toLowerCase())) continue;
          try {
            const dirReal = await fs.realpath(absEntry);
            if (!isSubPath(rootReal, dirReal)) continue;
            if (ancestors.has(dirReal)) continue;
            const nextAncestors = new Set(ancestors);
            nextAncestors.add(dirReal);
            subTasks.push(visit(absEntry, relPosix, depth + 1, nextAncestors));
          } catch {
            // Skip unreadable dirs
          }
          continue;
        }

        if (entry.isSymbolicLink()) {
          try {
            const targetReal = await fs.realpath(absEntry);
            if (!isSubPath(rootReal, targetReal)) continue;
            const stat = await fs.stat(targetReal);
            if (stat.isFile()) {
              if (!seenRel.has(relPosix)) {
                seenRel.add(relPosix);
                results.push(relPosix);
              }
            } else if (
              stat.isDirectory() &&
              shouldFollowDirSymlink(relDirPosix) &&
              !pruneSet.has(name.toLowerCase()) &&
              !ancestors.has(targetReal)
            ) {
              const nextAncestors = new Set(ancestors);
              nextAncestors.add(targetReal);
              subTasks.push(visit(absEntry, relPosix, depth + 1, nextAncestors));
            }
          } catch {
            // Broken symlink; ignore
          }
          continue;
        }

        if (entry.isFile()) {
          if (!seenRel.has(relPosix)) {
            seenRel.add(relPosix);
            results.push(relPosix);
          }
        }
      }

      if (subTasks.length > 0) {
        await Promise.all(subTasks);
      }
    };

    await visit(absRoot, "", 0, new Set<string>([rootReal]));
    results.sort();
    return results;
  };

  return {
    rootDir: absRoot,
    readFile,
    fileExists,
    walkFiles,
    realPath,
  };
}
