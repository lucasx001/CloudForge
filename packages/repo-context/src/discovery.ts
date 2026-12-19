import { normalizeGlobList, parseMarkdownFrontmatter } from "./frontmatter";
import {
  basenamePosix,
  dirnamePosix,
  normalizeRepoRelPath,
  resolveRelativeFromFile,
  shellQuotePosix,
} from "./path-utils";
import type {
  DiscoveryOptions,
  InstructionKind,
  NestedInstructionEntry,
  PathScopedRuleEntry,
  RepoContextAdapter,
  RepoContextIndex,
  RepoDiscoveryResult,
  RepoSkillMeta,
  RootInstructionDoc,
  RootInstructionMeta,
  SkillSource,
} from "./types";

const DEFAULT_MAX_ROOT_CHARS = 32_000;
const DEFAULT_MAX_SKILLS = 40;
const DEFAULT_MAX_DESCRIPTION_CHARS = 300;
const DEFAULT_MAX_SKILL_CATALOG_CHARS = 8_000;
const DEFAULT_MAX_NESTED_DEPTH = 6;
const DEFAULT_MAX_IMPORT_DEPTH = 5;
const DEFAULT_SKILL_PRIORITY: SkillSource[] = [
  "agents",
  "claude",
  "codex",
  "cursor",
];

const SKILL_SOURCE_DIRS: ReadonlyArray<{ source: SkillSource; dir: string }> = [
  { source: "agents", dir: ".agents/skills" },
  { source: "claude", dir: ".claude/skills" },
  { source: "codex", dir: ".codex/skills" },
  { source: "cursor", dir: ".cursor/skills" },
];

const SKILL_DIR_PREFIXES = SKILL_SOURCE_DIRS.map((s) => s.dir.toLowerCase());
const SUPPORTING_SUBDIR_NAMES = new Set([
  "rules",
  "references",
  "scripts",
  "assets",
]);

export const DEFAULT_PRUNE_DIRS = [
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  ".turbo",
  ".cache",
  "coverage",
  ".output",
  "out",
  "vendor",
  "target",
];

const ROOT_CANDIDATE_SPECS: ReadonlyArray<{
  exact: string;
  lower: string;
  dir: "" | ".claude";
  kind: InstructionKind;
}> = [
  { exact: "AGENTS.md", lower: "agents.md", dir: "", kind: "agents" },
  {
    exact: "AGENTS.override.md",
    lower: "agents.override.md",
    dir: "",
    kind: "agents_override",
  },
  { exact: "CLAUDE.md", lower: "claude.md", dir: "", kind: "claude" },
  {
    exact: ".claude/CLAUDE.md",
    lower: ".claude/claude.md",
    dir: ".claude",
    kind: "claude",
  },
  {
    exact: "CLAUDE.local.md",
    lower: "claude.local.md",
    dir: "",
    kind: "claude_local",
  },
];

const NESTED_KIND_BY_LOWER = new Map<string, NestedInstructionEntry["kind"]>([
  ["agents.md", "agents"],
  ["agents.override.md", "agents_override"],
  ["claude.md", "claude"],
]);

const NESTED_KIND_ORDER: Record<NestedInstructionEntry["kind"], number> = {
  agents: 0,
  agents_override: 1,
  claude: 2,
};

interface RawRootCandidate {
  path: string;
  kind: InstructionKind;
}

interface RawSkillCandidate {
  source: SkillSource;
  skillFile: string;
  skillDir: string;
  headContent: string;
  realPath?: string;
  supportingDirs: string[];
  supportingFileCount: number;
}

interface RawRuleCandidate {
  path: string;
  headContent: string;
}

interface ScanOutput {
  rootCandidates: RawRootCandidate[];
  nestedInstructions: NestedInstructionEntry[];
  rawRules: RawRuleCandidate[];
  rawSkills: RawSkillCandidate[];
  warnings: string[];
}

function isInsideSkillDir(normPath: string): boolean {
  const lower = normPath.toLowerCase();
  return SKILL_DIR_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

function isPrunedPath(normPath: string, pruneSet: Set<string>): boolean {
  const segments = normPath.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (pruneSet.has((segments[i] ?? "").toLowerCase())) {
      return true;
    }
  }
  return false;
}

function resolveRootCandidatesFromListings(
  rootEntries: string[],
  claudeEntries: string[],
): RawRootCandidate[] {
  const result: RawRootCandidate[] = [];
  const seenLower = new Set<string>();

  const rootByLower = new Map<string, string>();
  for (const name of rootEntries) {
    const clean = name.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    // Keep exact case if duplicate on case-sensitive fs, prefer exact canonical match later
    if (!rootByLower.has(lower)) {
      rootByLower.set(lower, clean);
    }
  }
  // Prefer exact canonical casing when multiple files differ only by case
  for (const spec of ROOT_CANDIDATE_SPECS) {
    if (spec.dir === "" && rootEntries.includes(spec.exact)) {
      rootByLower.set(spec.lower, spec.exact);
    }
  }

  const claudeByLower = new Map<string, string>();
  for (const name of claudeEntries) {
    const clean = name.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (!claudeByLower.has(lower)) {
      claudeByLower.set(lower, clean);
    }
  }
  if (claudeEntries.includes("CLAUDE.md")) {
    claudeByLower.set("claude.md", "CLAUDE.md");
  }

  for (const spec of ROOT_CANDIDATE_SPECS) {
    let foundPath: string | undefined;
    if (spec.dir === "") {
      foundPath = rootByLower.get(spec.lower);
    } else {
      const base = claudeByLower.get("claude.md");
      if (base) foundPath = `.claude/${base}`;
    }
    if (!foundPath) continue;
    const norm = normalizeRepoRelPath(foundPath);
    if (!norm) continue;
    const normLower = norm.toLowerCase();
    if (seenLower.has(normLower)) continue;
    seenLower.add(normLower);
    result.push({ path: norm, kind: spec.kind });
  }

  return result;
}

function buildExecScanCommand(maxNestedDepth: number): string {
  const pruneNameExpr = DEFAULT_PRUNE_DIRS.map(
    (d) => `-name ${shellQuotePosix(d)}`,
  ).join(" -o ");
  const skillPruneExpr = SKILL_SOURCE_DIRS.map(
    (s) => `-path ${shellQuotePosix(`./${s.dir}`)}`,
  ).join(" -o ");
  const skillSourcesList = SKILL_SOURCE_DIRS.map(
    (s) => `${s.source}:${s.dir}`,
  ).join(" ");

  // Single POSIX sh + find pass; zero node/python3 dependency.
  return [
    "echo '===CF_ROOT==='",
    "ls -1Ap 2>/dev/null | grep -v '/$' || true",
    "echo '===CF_CLAUDE_DIR==='",
    "if [ -d .claude ]; then ls -1Ap .claude 2>/dev/null | grep -v '/$' || true; fi",
    "echo '===CF_NESTED==='",
    `find . -maxdepth ${Math.max(1, maxNestedDepth)} \\( -type d \\( ${pruneNameExpr} \\) -prune \\) -o \\( -type d \\( ${skillPruneExpr} \\) -prune \\) -o \\( -type f \\( -iname 'AGENTS.md' -o -iname 'AGENTS.override.md' -o -iname 'CLAUDE.md' \\) -print \\) 2>/dev/null | sort || true`,
    "echo '===CF_RULES==='",
    "if [ -d .claude/rules ]; then",
    "  find -L .claude/rules -maxdepth 4 -type f -name '*.md' 2>/dev/null | sort | while IFS= read -r rf; do",
    '    [ -n "$rf" ] || continue',
    '    echo "===CF_RULE_FILE:${rf}==="',
    '    head -n 60 "$rf" 2>/dev/null || true',
    "    echo '===CF_CONTENT_END==='",
    "  done",
    "fi",
    "echo '===CF_SKILLS==='",
    `for entry in ${skillSourcesList}; do`,
    '  src="${entry%%:*}"',
    '  sdir="${entry#*:}"',
    '  [ -d "$sdir" ] || continue',
    '  find -L "$sdir" -maxdepth 3 -type f -name \'SKILL.md\' 2>/dev/null | sort | while IFS= read -r sf; do',
    '    [ -n "$sf" ] || continue',
    '    d="$(dirname "$sf")"',
    '    rp="$(realpath "$sf" 2>/dev/null || readlink -f "$sf" 2>/dev/null || echo "")"',
    '    sdirs=""',
    "    for sub in rules references scripts assets; do",
    '      if [ -d "$d/$sub" ]; then',
    '        if [ -n "$sdirs" ]; then sdirs="${sdirs},${sub}"; else sdirs="${sub}"; fi',
    "      fi",
    "    done",
    '    fcount="$(find -L "$d" -maxdepth 4 -type f 2>/dev/null | wc -l | tr -d \' \')"',
    '    echo "===CF_SKILL_FILE:${src}|${sf}|${rp}|${sdirs}|${fcount}==="',
    '    head -n 80 "$sf" 2>/dev/null || true',
    "    echo '===CF_CONTENT_END==='",
    "  done",
    "done",
    "echo '===CF_END==='",
  ].join("\n");
}

function parseExecScanOutput(stdout: string): ScanOutput {
  const lines = stdout.split(/\r?\n/);
  const rootEntries: string[] = [];
  const claudeEntries: string[] = [];
  const nestedInstructions: NestedInstructionEntry[] = [];
  const rawRules: RawRuleCandidate[] = [];
  const rawSkills: RawSkillCandidate[] = [];
  const warnings: string[] = [];

  type Section = "none" | "root" | "claude" | "nested" | "rules" | "skills";
  let section: Section = "none";
  let activeRulePath: string | null = null;
  let activeSkill: Omit<RawSkillCandidate, "headContent"> | null = null;
  let buffer: string[] = [];

  for (const line of lines) {
    if (activeRulePath !== null) {
      if (line === "===CF_CONTENT_END===") {
        rawRules.push({
          path: activeRulePath,
          headContent: buffer.join("\n"),
        });
        activeRulePath = null;
        buffer = [];
        continue;
      }
      buffer.push(line);
      continue;
    }

    if (activeSkill !== null) {
      if (line === "===CF_CONTENT_END===") {
        rawSkills.push({
          ...activeSkill,
          headContent: buffer.join("\n"),
        });
        activeSkill = null;
        buffer = [];
        continue;
      }
      buffer.push(line);
      continue;
    }

    if (line === "===CF_ROOT===") {
      section = "root";
      continue;
    }
    if (line === "===CF_CLAUDE_DIR===") {
      section = "claude";
      continue;
    }
    if (line === "===CF_NESTED===") {
      section = "nested";
      continue;
    }
    if (line === "===CF_RULES===") {
      section = "rules";
      continue;
    }
    if (line === "===CF_SKILLS===") {
      section = "skills";
      continue;
    }
    if (line === "===CF_END===") {
      section = "none";
      continue;
    }

    if (section === "root") {
      if (line.trim()) rootEntries.push(line.trim());
    } else if (section === "claude") {
      if (line.trim()) claudeEntries.push(line.trim());
    } else if (section === "nested") {
      const norm = normalizeRepoRelPath(line.trim());
      if (!norm) continue;
      const dir = dirnamePosix(norm);
      if (!dir) continue; // root instructions handled separately
      if (isInsideSkillDir(norm)) continue;
      const baseLower = basenamePosix(norm).toLowerCase();
      const kind = NESTED_KIND_BY_LOWER.get(baseLower);
      if (!kind) continue;
      nestedInstructions.push({ path: norm, dir, kind });
    } else if (section === "rules") {
      if (line.startsWith("===CF_RULE_FILE:") && line.endsWith("===")) {
        const rawPath = line.slice("===CF_RULE_FILE:".length, -3);
        const norm = normalizeRepoRelPath(rawPath);
        if (norm) {
          activeRulePath = norm;
          buffer = [];
        }
      }
    } else if (section === "skills") {
      if (line.startsWith("===CF_SKILL_FILE:") && line.endsWith("===")) {
        const meta = line.slice("===CF_SKILL_FILE:".length, -3);
        const parts = meta.split("|");
        const src = parts[0] as SkillSource;
        const normFile = normalizeRepoRelPath(parts[1] ?? "");
        const realPath = parts[2]?.trim() || undefined;
        const supportingDirs = (parts[3] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const totalFiles = Number.parseInt(parts[4] ?? "0", 10);
        const supportingFileCount = Number.isFinite(totalFiles)
          ? Math.max(0, totalFiles - 1)
          : 0;
        if (normFile && (src === "agents" || src === "claude" || src === "codex" || src === "cursor")) {
          activeSkill = {
            source: src,
            skillFile: normFile,
            skillDir: dirnamePosix(normFile),
            realPath,
            supportingDirs,
            supportingFileCount,
          };
          buffer = [];
        }
      }
    }
  }

  return {
    rootCandidates: resolveRootCandidatesFromListings(rootEntries, claudeEntries),
    nestedInstructions,
    rawRules,
    rawSkills,
    warnings,
  };
}

async function scanWithWalkFiles(
  adapter: RepoContextAdapter,
  maxNestedDepth: number,
): Promise<ScanOutput> {
  const warnings: string[] = [];
  const pruneSet = new Set(DEFAULT_PRUNE_DIRS.map((d) => d.toLowerCase()));

  const walked = adapter.walkFiles
    ? await adapter.walkFiles({
        maxDepth: Math.max(maxNestedDepth + 2, 8),
        pruneDirs: DEFAULT_PRUNE_DIRS,
      })
    : [];

  const rootEntries: string[] = [];
  const claudeEntries: string[] = [];
  const nestedInstructions: NestedInstructionEntry[] = [];
  const rulePaths: string[] = [];
  const skillEntries: Array<{
    source: SkillSource;
    skillFile: string;
    skillDir: string;
  }> = [];
  const skillDirFiles = new Map<string, string[]>();

  // First normalize all walked files
  const normalizedFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const raw of walked) {
    const norm = normalizeRepoRelPath(raw);
    if (!norm) continue;
    if (isPrunedPath(norm, pruneSet)) continue;
    if (seenFiles.has(norm)) continue;
    seenFiles.add(norm);
    normalizedFiles.push(norm);
  }

  for (const norm of normalizedFiles) {
    const lower = norm.toLowerCase();
    const dir = dirnamePosix(norm);
    const base = basenamePosix(norm);
    const baseLower = base.toLowerCase();
    const depth = dir ? dir.split("/").length : 0;

    if (dir === "") {
      rootEntries.push(base);
    } else if (dir.toLowerCase() === ".claude") {
      claudeEntries.push(base);
    }

    // Track skill source files
    let matchedSkillSource: { source: SkillSource; prefix: string } | null = null;
    for (const s of SKILL_SOURCE_DIRS) {
      const prefix = `${s.dir.toLowerCase()}/`;
      if (lower.startsWith(prefix)) {
        matchedSkillSource = { source: s.source, prefix };
        break;
      }
    }

    if (matchedSkillSource) {
      // Collect files inside skill dir for supporting dir/count calculation
      const relInsideSource = norm.slice(matchedSkillSource.prefix.length);
      const firstSeg = relInsideSource.split("/")[0];
      if (firstSeg) {
        const sDirKey = `${norm.slice(0, matchedSkillSource.prefix.length)}${firstSeg}`;
        const arr = skillDirFiles.get(sDirKey);
        if (arr) arr.push(norm);
        else skillDirFiles.set(sDirKey, [norm]);
      }

      if (base === "SKILL.md") {
        // Enforce maxdepth 3 inside skill source dir (e.g. .agents/skills/<name>/SKILL.md or nested group)
        const relSegments = relInsideSource.split("/");
        if (relSegments.length <= 3) {
          skillEntries.push({
            source: matchedSkillSource.source,
            skillFile: norm,
            skillDir: dir,
          });
        }
      }
      // CRITICAL: Never treat any file inside skill dirs as a nested project instruction!
      continue;
    }

    // Path-scoped rules under .claude/rules/
    if (lower.startsWith(".claude/rules/") && lower.endsWith(".md")) {
      const relRule = norm.slice(".claude/rules/".length);
      if (relRule.split("/").length <= 4) {
        rulePaths.push(norm);
      }
      continue;
    }

    // Nested instructions (skip root dir & respect maxNestedDepth)
    if (dir !== "" && depth < maxNestedDepth) {
      const kind = NESTED_KIND_BY_LOWER.get(baseLower);
      if (kind) {
        nestedInstructions.push({ path: norm, dir, kind });
      }
    }
  }

  // Fallback when walkFiles returned empty and adapter wasn't given walkFiles: probe root candidates
  let rootCandidates = resolveRootCandidatesFromListings(
    rootEntries,
    claudeEntries,
  );
  if (!adapter.walkFiles && rootCandidates.length === 0) {
    const probed: RawRootCandidate[] = [];
    const seenLower = new Set<string>();
    for (const spec of ROOT_CANDIDATE_SPECS) {
      const exists = adapter.fileExists
        ? await adapter.fileExists(spec.exact)
        : (await adapter.readFile(spec.exact)) !== null;
      if (exists && !seenLower.has(spec.lower)) {
        seenLower.add(spec.lower);
        probed.push({ path: spec.exact, kind: spec.kind });
      }
    }
    rootCandidates = probed;
  }

  rulePaths.sort();
  skillEntries.sort((a, b) => a.skillFile.localeCompare(b.skillFile));

  const [rawRules, rawSkills] = await Promise.all([
    Promise.all(
      rulePaths.map(async (p): Promise<RawRuleCandidate | null> => {
        const content = await adapter.readFile(p);
        if (content === null) return null;
        return { path: p, headContent: content };
      }),
    ),
    Promise.all(
      skillEntries.map(async (entry): Promise<RawSkillCandidate | null> => {
        const [content, rp] = await Promise.all([
          adapter.readFile(entry.skillFile),
          adapter.realPath ? adapter.realPath(entry.skillFile) : Promise.resolve(null),
        ]);
        if (content === null) return null;

        // Calculate supporting subdirs and file count strictly under entry.skillDir
        const dirPrefix = `${entry.skillDir}/`;
        const filesUnderRoot = normalizedFiles.filter(
          (f) => f.startsWith(dirPrefix) && f !== entry.skillFile,
        );
        const subDirSet = new Set<string>();
        for (const f of filesUnderRoot) {
          const first = f.slice(dirPrefix.length).split("/")[0];
          if (first && SUPPORTING_SUBDIR_NAMES.has(first)) {
            subDirSet.add(first);
          }
        }

        return {
          source: entry.source,
          skillFile: entry.skillFile,
          skillDir: entry.skillDir,
          headContent: content,
          realPath: rp ?? undefined,
          supportingDirs: Array.from(subDirSet).sort(),
          supportingFileCount: filesUnderRoot.length,
        };
      }),
    ),
  ]);

  return {
    rootCandidates,
    nestedInstructions,
    rawRules: rawRules.filter((r): r is RawRuleCandidate => r !== null),
    rawSkills: rawSkills.filter((s): s is RawSkillCandidate => s !== null),
    warnings,
  };
}

function hasUnclosedFrontmatter(content: string): boolean {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return false;
  const rest = normalized.slice(4);
  const lines = rest.split("\n");
  return !lines.some((l) => {
    const t = l.trim();
    return t === "---" || t === "...";
  });
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const IMPORT_TOKEN_RE = /(?:^|(?<=[\s(]))@([^\s`'")\]>]+)/g;

function cleanImportToken(raw: string): string {
  return raw.replace(/[.,;:!?]+$/, "");
}

function isLikelyEmailPrefix(line: string, atIndex: number): boolean {
  if (atIndex <= 0) return false;
  const prev = line[atIndex - 1] ?? "";
  return /[A-Za-z0-9._%+-]/.test(prev);
}

function looksLikeImportCandidate(target: string): boolean {
  if (!target) return false;
  if (target.startsWith("/") || target.startsWith("http://") || target.startsWith("https://")) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(target)) return false;
  // Require a path separator or file extension to skip casual `@mention` words
  if (!target.includes("/") && !target.includes(".")) return false;
  return true;
}

async function expandImportsRecursive(params: {
  adapter: RepoContextAdapter;
  filePath: string;
  content: string;
  visited: Set<string>;
  importedPaths: string[];
  depth: number;
  maxDepth: number;
}): Promise<string> {
  const { adapter, filePath, content, visited, importedPaths, depth, maxDepth } =
    params;

  if (depth >= maxDepth) {
    return content;
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const outLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      outLines.push(line);
      continue;
    }

    if (inFence) {
      outLines.push(line);
      continue;
    }

    // Handle standalone `@path` line (the most common Claude Code import syntax)
    const trimmed = line.trim();
    const standaloneMatch = /^@([^\s`'")\]>]+)$/.exec(trimmed);
    if (standaloneMatch) {
      const rawTarget = cleanImportToken(standaloneMatch[1]!);
      if (looksLikeImportCandidate(rawTarget)) {
        const resolved = resolveRelativeFromFile(filePath, rawTarget);
        if (resolved) {
          const resolvedLower = resolved.toLowerCase();
          if (visited.has(resolvedLower)) {
            if (!importedPaths.includes(resolved)) {
              importedPaths.push(resolved);
            }
            outLines.push(`<!-- @${rawTarget} 已加载于上方 -->`);
            continue;
          }
          const importedContent = await adapter.readFile(resolved);
          if (importedContent !== null) {
            visited.add(resolvedLower);
            if (!importedPaths.includes(resolved)) {
              importedPaths.push(resolved);
            }
            const expanded = await expandImportsRecursive({
              adapter,
              filePath: resolved,
              content: importedContent,
              visited,
              importedPaths,
              depth: depth + 1,
              maxDepth,
            });
            outLines.push(
              `<!-- BEGIN @${rawTarget} (${resolved}) -->\n${expanded.trimEnd()}\n<!-- END @${rawTarget} -->`,
            );
            continue;
          }
        }
      }
      outLines.push(line);
      continue;
    }

    // Scan inline `@path` tokens outside backtick spans
    if (!line.includes("@")) {
      outLines.push(line);
      continue;
    }

    // Split by inline code spans so even indices are plain text
    const segments = line.split(/(`[^`]*`)/g);
    let modified = false;
    const expandedBlocks: string[] = [];

    for (let sIdx = 0; sIdx < segments.length; sIdx += 2) {
      const seg = segments[sIdx] ?? "";
      IMPORT_TOKEN_RE.lastIndex = 0;
      let rebuilt = "";
      let lastEnd = 0;
      let m: RegExpExecArray | null;

      while ((m = IMPORT_TOKEN_RE.exec(seg)) !== null) {
        const atPos = m.index;
        if (isLikelyEmailPrefix(seg, atPos)) continue;
        const rawToken = m[1]!;
        const target = cleanImportToken(rawToken);
        if (!looksLikeImportCandidate(target)) continue;

        const resolved = resolveRelativeFromFile(filePath, target);
        if (!resolved) continue;
        const resolvedLower = resolved.toLowerCase();

        if (visited.has(resolvedLower)) {
          if (!importedPaths.includes(resolved)) {
            importedPaths.push(resolved);
          }
          rebuilt += seg.slice(lastEnd, atPos);
          rebuilt += `<!-- @${target} 已加载于上方 -->`;
          lastEnd = atPos + 1 + target.length;
          modified = true;
          continue;
        }

        const importedContent = await adapter.readFile(resolved);
        if (importedContent !== null) {
          visited.add(resolvedLower);
          if (!importedPaths.includes(resolved)) {
            importedPaths.push(resolved);
          }
          const expanded = await expandImportsRecursive({
            adapter,
            filePath: resolved,
            content: importedContent,
            visited,
            importedPaths,
            depth: depth + 1,
            maxDepth,
          });
          expandedBlocks.push(
            `<!-- BEGIN @${target} (${resolved}) -->\n${expanded.trimEnd()}\n<!-- END @${target} -->`,
          );
          modified = true;
        }
      }

      if (lastEnd > 0) {
        rebuilt += seg.slice(lastEnd);
        segments[sIdx] = rebuilt;
      }
    }

    if (modified) {
      outLines.push(segments.join(""));
      for (const blk of expandedBlocks) {
        outLines.push(blk);
      }
    } else {
      outLines.push(line);
    }
  }

  return outLines.join("\n");
}

function truncateHeadTail(
  content: string,
  budget: number,
  filePath: string,
): string {
  if (content.length <= budget) return content;
  const note = `\n\n...（${filePath} 共 ${content.length} 字符，已按公平预算截断至约 ${budget} 字符；涉及细节时请使用 read_file 读取完整文件）...\n\n`;
  const usable = Math.max(0, budget - note.length);
  if (usable < 80) {
    return content.slice(0, Math.max(0, budget));
  }
  const headLen = Math.floor(usable * 0.75);
  const tailLen = usable - headLen;
  return `${content.slice(0, headLen)}${note}${content.slice(content.length - tailLen)}`;
}

/**
 * Water-filling (max-min fair) budget allocation across root instructions.
 * Smaller files receive their full content first so a huge `AGENTS.md`
 * never starves a smaller `CLAUDE.md`.
 */
function allocateFairBudgets(
  lengths: number[],
  totalBudget: number,
): number[] {
  const count = lengths.length;
  const allocations = new Array<number>(count).fill(0);
  if (count === 0) return allocations;

  const total = lengths.reduce((sum, n) => sum + n, 0);
  if (total <= totalBudget) {
    return [...lengths];
  }

  const order = lengths
    .map((len, idx) => ({ len, idx }))
    .sort((a, b) => a.len - b.len);

  let remainingBudget = totalBudget;
  let remainingCount = count;

  for (const item of order) {
    const share = Math.floor(remainingBudget / remainingCount);
    if (item.len <= share) {
      allocations[item.idx] = item.len;
      remainingBudget -= item.len;
    } else {
      allocations[item.idx] = share;
      remainingBudget -= share;
    }
    remainingCount--;
  }

  return allocations;
}

function truncateDescription(desc: string, maxChars: number): string {
  const normalized = desc.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function buildSkillCatalogText(skills: RepoSkillMeta[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => {
    const globHint =
      s.globs.length > 0 ? `（适用：${s.globs.join(", ")}）` : "";
    return `- \`${s.name}\` [${s.source}]：${s.description}${globHint}`;
  });
  return lines.join("\n");
}

function buildPromptBlock(
  rootDocs: RootInstructionDoc[],
  skills: RepoSkillMeta[],
  skillCatalogTruncated: boolean,
  pathScopedRules: PathScopedRuleEntry[],
  nestedInstructions: NestedInstructionEntry[],
): string {
  const sections: string[] = [];

  if (rootDocs.length > 0) {
    const docBlocks = rootDocs.map((doc) => {
      const truncHint = doc.truncated ? "（已按预算截断）" : "";
      return `### \`${doc.path}\`${truncHint}\n\n${doc.content}`;
    });
    sections.push(`## 仓库根级规范\n\n${docBlocks.join("\n\n---\n\n")}`);
  }

  if (skills.length > 0) {
    const catalogText = buildSkillCatalogText(skills);
    const truncNote = skillCatalogTruncated
      ? "\n\n（Skill 目录已达到上限，部分低优先级或超出预算的 Skill 未列出）"
      : "";
    sections.push(
      `## 可用仓库 Skills（Level-1 目录）\n\n当任务或修改的文件涉及对应领域时，请先调用 \`load_skill\` 工具加载完整技能说明（按需三级加载）。\n\n${catalogText}${truncNote}`,
    );
  }

  if (nestedInstructions.length > 0 || pathScopedRules.length > 0) {
    const hints: string[] = [];
    if (nestedInstructions.length > 0) {
      hints.push(
        `检测到 ${nestedInstructions.length} 个子目录规范文件，读取或修改对应目录文件时将自动按需注入。`,
      );
    }
    if (pathScopedRules.length > 0) {
      hints.push(
        `检测到 ${pathScopedRules.length} 个路径级规则（\`.claude/rules/*.md\`），命中 glob 时将自动按需注入。`,
      );
    }
    sections.push(`## 渐进式规范说明\n\n${hints.join("\n")}`);
  }

  return sections.join("\n\n");
}

function buildSubagentDigest(
  rootDocs: RootInstructionDoc[],
  skills: RepoSkillMeta[],
): string {
  const sections: string[] = [];
  if (rootDocs.length > 0) {
    const list = rootDocs
      .map((d) => `- \`${d.path}\` (${d.charCount} chars)`)
      .join("\n");
    sections.push(`已加载根级规范：\n${list}`);
  }
  if (skills.length > 0) {
    sections.push(
      `可用 Skills：${skills.map((s) => `\`${s.name}\``).join(", ")}`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Discover repository instructions (`AGENTS.md`, `CLAUDE.md`, `@import`,
 * nested instructions, `.claude/rules/*.md`) and skills across standard directories.
 *
 * Uses a single POSIX `sh` + `find` fast-path when `adapter.exec` is available,
 * and falls back cleanly to pure filesystem walking otherwise.
 */
export async function discoverRepoContext(
  adapter: RepoContextAdapter,
  options: DiscoveryOptions = {},
): Promise<RepoDiscoveryResult> {
  const maxRootChars = Math.max(200, options.maxRootChars ?? DEFAULT_MAX_ROOT_CHARS);
  const maxSkills = Math.max(0, options.maxSkills ?? DEFAULT_MAX_SKILLS);
  const maxDescriptionChars = Math.max(
    40,
    options.maxDescriptionChars ?? DEFAULT_MAX_DESCRIPTION_CHARS,
  );
  const maxSkillCatalogChars = Math.max(
    200,
    options.maxSkillCatalogChars ?? DEFAULT_MAX_SKILL_CATALOG_CHARS,
  );
  const skillPriority = options.skillSourcePriority ?? DEFAULT_SKILL_PRIORITY;
  const maxNestedDepth = Math.max(1, options.maxNestedDepth ?? DEFAULT_MAX_NESTED_DEPTH);
  const maxImportDepth = Math.max(0, options.maxImportDepth ?? DEFAULT_MAX_IMPORT_DEPTH);

  const priorityRank = new Map<SkillSource, number>();
  skillPriority.forEach((src, idx) => priorityRank.set(src, idx));

  // Step 1: Scan via exec fast-path or pure FS fallback
  let scan: ScanOutput;
  if (adapter.exec) {
    const cmd = buildExecScanCommand(maxNestedDepth);
    try {
      const res = await adapter.exec(cmd, { timeoutMs: 20_000 });
      if (res.exitCode === 0 && res.stdout.includes("===CF_ROOT===")) {
        scan = parseExecScanOutput(res.stdout);
      } else {
        scan = await scanWithWalkFiles(adapter, maxNestedDepth);
      }
    } catch {
      scan = await scanWithWalkFiles(adapter, maxNestedDepth);
    }
  } else {
    scan = await scanWithWalkFiles(adapter, maxNestedDepth);
  }

  // Step 2: Deduplicate & sort nested instructions
  const nestedSeen = new Set<string>();
  const nestedInstructions: NestedInstructionEntry[] = [];
  for (const entry of scan.nestedInstructions) {
    if (isInsideSkillDir(entry.path)) continue;
    const key = entry.path.toLowerCase();
    if (nestedSeen.has(key)) continue;
    nestedSeen.add(key);
    nestedInstructions.push(entry);
  }
  nestedInstructions.sort((a, b) => {
    const dirCmp = a.dir.localeCompare(b.dir);
    if (dirCmp !== 0) return dirCmp;
    const ka = NESTED_KIND_ORDER[a.kind] ?? 9;
    const kb = NESTED_KIND_ORDER[b.kind] ?? 9;
    if (ka !== kb) return ka - kb;
    return a.path.localeCompare(b.path);
  });

  // Step 3: Read root instructions & expand @imports with shared visitedPaths dedup
  const visitedPaths = new Set<string>();
  const rootExpandedDocs: Array<{
    path: string;
    kind: InstructionKind;
    rawContent: string;
    expandedContent: string;
    importedPaths: string[];
  }> = [];

  for (const candidate of scan.rootCandidates) {
    const raw = await adapter.readFile(candidate.path);
    if (raw === null) continue;
    const lowerPath = candidate.path.toLowerCase();
    if (visitedPaths.has(lowerPath)) continue;
    visitedPaths.add(lowerPath);

    const importedPaths: string[] = [];
    const expanded = await expandImportsRecursive({
      adapter,
      filePath: candidate.path,
      content: raw,
      visited: visitedPaths,
      importedPaths,
      depth: 0,
      maxDepth: maxImportDepth,
    });

    rootExpandedDocs.push({
      path: candidate.path,
      kind: candidate.kind,
      rawContent: raw,
      expandedContent: expanded,
      importedPaths,
    });
  }

  // Step 4: Fair water-filling budget allocation across root instructions
  const lengths = rootExpandedDocs.map((d) => d.expandedContent.length);
  const allocations = allocateFairBudgets(lengths, maxRootChars);
  const rootInstructionDocs: RootInstructionDoc[] = rootExpandedDocs.map(
    (doc, idx) => {
      const budget = allocations[idx] ?? doc.expandedContent.length;
      const truncated = doc.expandedContent.length > budget;
      const content = truncated
        ? truncateHeadTail(doc.expandedContent, budget, doc.path)
        : doc.expandedContent;
      return {
        path: doc.path,
        kind: doc.kind,
        charCount: doc.expandedContent.length,
        includedChars: content.length,
        truncated,
        importedPaths: doc.importedPaths,
        rawContent: doc.rawContent,
        content,
      };
    },
  );

  const rootInstructionsMeta: RootInstructionMeta[] = rootInstructionDocs.map(
    (doc) => ({
      path: doc.path,
      kind: doc.kind,
      charCount: doc.charCount,
      includedChars: doc.includedChars,
      truncated: doc.truncated,
      importedPaths: [...doc.importedPaths],
    }),
  );

  // Step 5: Parse path-scoped rules (.claude/rules/*.md)
  const pathScopedRules: PathScopedRuleEntry[] = [];
  for (const rawRule of scan.rawRules) {
    let head = rawRule.headContent;
    if (hasUnclosedFrontmatter(head)) {
      const full = await adapter.readFile(rawRule.path);
      if (full !== null) head = full;
    }
    const parsed = parseMarkdownFrontmatter(head);
    const globs = [
      ...normalizeGlobList(parsed.data.paths),
      ...normalizeGlobList(parsed.data.globs),
    ];
    const uniqueGlobs = Array.from(new Set(globs));
    const desc =
      typeof parsed.data.description === "string"
        ? parsed.data.description.trim()
        : undefined;
    pathScopedRules.push({
      path: rawRule.path,
      ...(desc ? { description: desc } : {}),
      globs: uniqueGlobs,
    });
  }
  pathScopedRules.sort((a, b) => a.path.localeCompare(b.path));

  // Step 6: Parse, deduplicate (by realPath & normalized name), and cap skills
  const parsedSkills: RepoSkillMeta[] = [];
  for (const rawSkill of scan.rawSkills) {
    let head = rawSkill.headContent;
    if (hasUnclosedFrontmatter(head)) {
      const full = await adapter.readFile(rawSkill.skillFile);
      if (full !== null) head = full;
    }
    const parsed = parseMarkdownFrontmatter(head);
    const fallbackName = basenamePosix(rawSkill.skillDir);
    const rawName =
      typeof parsed.data.name === "string" && parsed.data.name.trim()
        ? parsed.data.name.trim()
        : fallbackName;
    const rawDesc =
      typeof parsed.data.description === "string" && parsed.data.description.trim()
        ? parsed.data.description.trim()
        : parsed.body
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith("#")) ?? "";

    const globs = Array.from(
      new Set([
        ...normalizeGlobList(parsed.data.globs),
        ...normalizeGlobList(parsed.data.paths),
      ]),
    );

    const userInvocable =
      parsed.data["user-invocable"] === false ||
      parsed.data.userInvocable === false
        ? false
        : true;
    const disableModelInvocation =
      parsed.data["disable-model-invocation"] === true ||
      parsed.data.disableModelInvocation === true
        ? true
        : false;

    const license =
      typeof parsed.data.license === "string"
        ? parsed.data.license.trim()
        : undefined;
    const compatibility =
      typeof parsed.data.compatibility === "string"
        ? parsed.data.compatibility.trim()
        : undefined;
    const metadata =
      parsed.data.metadata &&
      typeof parsed.data.metadata === "object" &&
      !Array.isArray(parsed.data.metadata)
        ? (parsed.data.metadata as Record<string, unknown>)
        : undefined;

    parsedSkills.push({
      name: rawName,
      description: truncateDescription(rawDesc, maxDescriptionChars),
      skillFile: rawSkill.skillFile,
      skillDir: rawSkill.skillDir,
      source: rawSkill.source,
      globs,
      userInvocable,
      disableModelInvocation,
      ...(rawSkill.realPath ? { realPath: rawSkill.realPath } : {}),
      supportingDirs: rawSkill.supportingDirs,
      supportingFileCount: rawSkill.supportingFileCount,
      ...(license ? { license } : {}),
      ...(compatibility ? { compatibility } : {}),
      ...(metadata ? { metadata } : {}),
    });
  }

  // Sort by source priority first, then skill name
  parsedSkills.sort((a, b) => {
    const ra = priorityRank.get(a.source) ?? 99;
    const rb = priorityRank.get(b.source) ?? 99;
    if (ra !== rb) return ra - rb;
    return a.name.localeCompare(b.name);
  });

  const seenRealPaths = new Set<string>();
  const seenNames = new Set<string>();
  const dedupedSkills: RepoSkillMeta[] = [];

  for (const skill of parsedSkills) {
    const rpKey = skill.realPath?.toLowerCase();
    if (rpKey && seenRealPaths.has(rpKey)) continue;
    const nameKey = skill.name.toLowerCase().trim();
    if (seenNames.has(nameKey)) continue;
    if (rpKey) seenRealPaths.add(rpKey);
    seenNames.add(nameKey);
    dedupedSkills.push(skill);
  }

  // Respect maxSkills and maxSkillCatalogChars
  const skills: RepoSkillMeta[] = [];
  let skillCatalogTruncated = false;
  let catalogChars = 0;

  for (const skill of dedupedSkills) {
    if (skills.length >= maxSkills) {
      skillCatalogTruncated = true;
      break;
    }
    const lineCost = buildSkillCatalogText([skill]).length + 1;
    if (skills.length > 0 && catalogChars + lineCost > maxSkillCatalogChars) {
      skillCatalogTruncated = true;
      break;
    }
    skills.push(skill);
    catalogChars += lineCost;
  }

  const index: RepoContextIndex = {
    version: 1,
    discoveredAt: new Date().toISOString(),
    rootInstructions: rootInstructionsMeta,
    nestedInstructions,
    pathScopedRules,
    skills,
    skillCatalogTruncated,
    warnings: scan.warnings,
  };

  const promptBlock = buildPromptBlock(
    rootInstructionDocs,
    skills,
    skillCatalogTruncated,
    pathScopedRules,
    nestedInstructions,
  );
  const subagentDigest = buildSubagentDigest(rootInstructionDocs, skills);

  return {
    index,
    rootInstructionDocs,
    promptBlock,
    subagentDigest,
  };
}
