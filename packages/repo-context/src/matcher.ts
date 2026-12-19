import { matchRepoGlob } from "./frontmatter";
import { basenamePosix, dirnamePosix, normalizeRepoRelPath } from "./path-utils";
import type {
  NestedInstructionEntry,
  PathScopedRuleEntry,
  RepoContextIndex,
  RepoSkillMeta,
} from "./types";

export interface MatchedSkillResult {
  skill: RepoSkillMeta;
  confidence: "explicit" | "heuristic";
  score: number;
  reasons: string[];
}

const NESTED_KIND_ORDER: Record<NestedInstructionEntry["kind"], number> = {
  agents: 0,
  agents_override: 1,
  claude: 2,
};

function toLowerSet(values?: Iterable<string>): Set<string> {
  const out = new Set<string>();
  if (!values) return out;
  for (const v of values) {
    if (v) out.add(v.toLowerCase());
  }
  return out;
}

/**
 * Match nested `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md` entries
 * along the ancestor directories of `filePath`, ordered root-to-leaf.
 * Within the same directory, ordering is `agents` -> `agents_override` -> `claude`.
 */
export function matchNestedInstructionsForPath(
  index: RepoContextIndex | null,
  filePath: string,
  alreadyInjected?: Iterable<string>,
): NestedInstructionEntry[] {
  if (!index || index.nestedInstructions.length === 0) return [];
  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return [];

  const fileDir = dirnamePosix(norm);
  if (!fileDir) return []; // Root directory is covered by rootInstructions

  const injected = new Set<string>();
  if (alreadyInjected) {
    for (const p of alreadyInjected) {
      const n = normalizeRepoRelPath(p);
      if (n) injected.add(n);
    }
  }

  // Build ancestor dirs root-to-leaf: e.g. ["apps", "apps/web", "apps/web/src"]
  const segments = fileDir.split("/");
  const ancestors: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    ancestors.push(segments.slice(0, i + 1).join("/"));
  }
  const ancestorDepth = new Map<string, number>();
  for (let i = 0; i < ancestors.length; i++) {
    ancestorDepth.set(ancestors[i]!, i);
  }

  const matched = index.nestedInstructions.filter((entry) => {
    if (injected.has(entry.path)) return false;
    return ancestorDepth.has(entry.dir);
  });

  matched.sort((a, b) => {
    const da = ancestorDepth.get(a.dir) ?? 0;
    const db = ancestorDepth.get(b.dir) ?? 0;
    if (da !== db) return da - db;
    const ka = NESTED_KIND_ORDER[a.kind] ?? 9;
    const kb = NESTED_KIND_ORDER[b.kind] ?? 9;
    if (ka !== kb) return ka - kb;
    return a.path.localeCompare(b.path);
  });

  return matched;
}

/**
 * Match `.claude/rules/*.md` entries whose `globs` match `filePath`.
 */
export function matchPathScopedRulesForPath(
  index: RepoContextIndex | null,
  filePath: string,
  alreadyInjected?: Iterable<string>,
): PathScopedRuleEntry[] {
  if (!index || index.pathScopedRules.length === 0) return [];
  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return [];

  const injected = new Set<string>();
  if (alreadyInjected) {
    for (const p of alreadyInjected) {
      const n = normalizeRepoRelPath(p);
      if (n) injected.add(n);
    }
  }

  return index.pathScopedRules.filter((rule) => {
    if (injected.has(rule.path)) return false;
    if (rule.globs.length === 0) return false;
    return rule.globs.some((glob) => matchRepoGlob(norm, glob));
  });
}

const GENERIC_SKILL_WORDS = new Set([
  "best",
  "practices",
  "practice",
  "guide",
  "guides",
  "rule",
  "rules",
  "code",
  "file",
  "files",
  "app",
  "apps",
  "web",
  "src",
  "lib",
  "use",
  "used",
  "using",
  "when",
  "with",
  "this",
  "that",
  "from",
  "for",
  "and",
  "the",
  "your",
  "project",
  "should",
  "skill",
  "skills",
  "helper",
  "utils",
  "util",
  "tool",
  "tools",
  "common",
  "core",
  "base",
  "config",
  "index",
  "main",
  "data",
  "type",
  "types",
  "script",
  "scripts",
  "vercel",
  "agent",
  "agents",
]);

function extractPathSignals(normPath: string): {
  keywords: Set<string>;
  rawSegments: Set<string>;
} {
  const lower = normPath.toLowerCase();
  const base = basenamePosix(lower);
  const segments = lower.split("/");
  const rawSegments = new Set<string>();
  const keywords = new Set<string>();

  for (const seg of segments) {
    rawSegments.add(seg);
    const stem = seg.replace(/\.[^.]+$/, "");
    for (const token of stem.split(/[-_.]+/)) {
      if (token.length >= 2) {
        rawSegments.add(token);
      }
    }
  }

  const isJsTs = /\.(?:tsx|jsx|ts|js|mjs|cjs|mts|cts)$/.test(base);
  const isReactFile = /\.(?:tsx|jsx)$/.test(base);
  const hasFrontendDir = segments.some((s) =>
    s === "components" || s === "pages" || s === "views" || s === "hooks",
  );
  const hasNextAppDir = segments.includes("app") && (
    isReactFile ||
    /^(?:page|layout|loading|error|not-found|template|route|default)\.(?:tsx|jsx|ts|js)$/.test(base)
  );
  const isNextConfig = /^next\.config\.(?:ts|js|mjs|cjs)$/.test(base);

  if (isReactFile) {
    for (const k of ["react", "jsx", "tsx", "component", "components", "frontend", "ui", "nextjs", "next.js", "rendering"]) {
      keywords.add(k);
    }
  } else if ((hasFrontendDir && isJsTs) || hasNextAppDir || isNextConfig) {
    for (const k of ["react", "nextjs", "next.js", "frontend", "components", "ui"]) {
      keywords.add(k);
    }
  }

  if (
    lower.endsWith(".sql") ||
    segments.includes("drizzle") ||
    segments.includes("prisma") ||
    segments.includes("migrations") ||
    base === "schema.ts" ||
    base === "schema.prisma" ||
    base === "drizzle.config.ts"
  ) {
    for (const k of ["sql", "postgres", "postgresql", "database", "drizzle", "prisma", "migration", "migrations", "schema"]) {
      keywords.add(k);
    }
  }

  if (
    lower.endsWith(".css") ||
    lower.endsWith(".scss") ||
    /^tailwind\.config\./.test(base) ||
    base === "globals.css" ||
    base === "postcss.config.mjs" ||
    base === "postcss.config.js"
  ) {
    for (const k of ["css", "tailwind", "tailwindcss", "styling", "style", "styles", "postcss"]) {
      keywords.add(k);
    }
  }

  if (
    lower.endsWith(".py") ||
    base === "pyproject.toml" ||
    base === "requirements.txt" ||
    base === "setup.py"
  ) {
    for (const k of ["python", "pytest", "fastapi", "django", "pydantic"]) {
      keywords.add(k);
    }
  }

  if (lower.endsWith(".go") || base === "go.mod" || base === "go.sum") {
    for (const k of ["golang", "go"]) {
      keywords.add(k);
    }
  }

  if (lower.endsWith(".rs") || base === "cargo.toml" || base === "cargo.lock") {
    for (const k of ["rust", "cargo"]) {
      keywords.add(k);
    }
  }

  if (
    /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|py|go|rs)$/.test(base) ||
    segments.includes("__tests__")
  ) {
    for (const k of ["test", "tests", "testing", "jest", "vitest", "playwright", "bun-test"]) {
      keywords.add(k);
    }
  }

  if (
    lower.startsWith(".github/workflows/") ||
    base === "dockerfile" ||
    /^docker-compose\./.test(base)
  ) {
    for (const k of ["ci", "github", "workflow", "workflows", "actions", "docker", "container", "deploy"]) {
      keywords.add(k);
    }
  }

  return { keywords, rawSegments };
}

function extractSkillKeywords(skill: RepoSkillMeta): {
  keywords: Set<string>;
  nameSegments: string[];
} {
  const keywords = new Set<string>();
  const nameLower = skill.name.toLowerCase();
  const nameSegments = nameLower
    .split(/[-_./\s]+/)
    .filter((s) => s.length >= 2 && !GENERIC_SKILL_WORDS.has(s));

  for (const seg of nameSegments) {
    keywords.add(seg);
  }

  const descLower = skill.description.toLowerCase();
  // Capture compound names like next.js before splitting
  if (descLower.includes("next.js")) {
    keywords.add("next.js");
    keywords.add("nextjs");
  }
  if (descLower.includes("tailwind css") || descLower.includes("tailwindcss")) {
    keywords.add("tailwind");
    keywords.add("tailwindcss");
  }
  if (descLower.includes("github actions")) {
    keywords.add("github");
    keywords.add("actions");
  }

  for (const token of descLower.split(/[^a-z0-9.+#-]+/)) {
    const clean = token.replace(/^\.+|\.+$/g, "");
    if (clean.length < 2) continue;
    if (GENERIC_SKILL_WORDS.has(clean)) continue;
    keywords.add(clean);
  }

  return { keywords, nameSegments };
}

/**
 * Match relevant skills for a file path using a two-tier strategy:
 * - Tier 1 (`explicit`): skill declares `globs` that match `filePath`.
 * - Tier 2 (`heuristic`): high-precision tech-stack/path signals match the skill
 *   (requires >= 2 distinct keyword hits or an exact non-generic skill-name segment
 *   in the path itself to avoid false positives).
 */
export function matchRelevantSkillsForPath(
  index: RepoContextIndex | null,
  filePath: string,
  opts?: {
    loadedSkills?: Iterable<string>;
    hintedSkills?: Iterable<string>;
  },
): MatchedSkillResult[] {
  if (!index || index.skills.length === 0) return [];
  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return [];

  const loaded = toLowerSet(opts?.loadedSkills);
  const hinted = toLowerSet(opts?.hintedSkills);
  const pathSignals = extractPathSignals(norm);
  const results: MatchedSkillResult[] = [];

  for (const skill of index.skills) {
    if (skill.disableModelInvocation) continue;
    const nameLower = skill.name.toLowerCase();
    if (loaded.has(nameLower) || hinted.has(nameLower)) continue;

    // Tier 1: Explicit glob match
    const matchedGlob = skill.globs.find((g) => matchRepoGlob(norm, g));
    if (matchedGlob) {
      results.push({
        skill,
        confidence: "explicit",
        score: 100,
        reasons: [`glob:${matchedGlob}`],
      });
      continue;
    }

    // Tier 2: Heuristic tech-stack & path signal match
    const skillTokens = extractSkillKeywords(skill);
    const hits: string[] = [];

    for (const kw of skillTokens.keywords) {
      if (pathSignals.keywords.has(kw)) {
        hits.push(kw);
      }
    }

    let exactNameSegmentHit: string | null = null;
    for (const seg of skillTokens.nameSegments) {
      if (seg.length >= 4 && pathSignals.rawSegments.has(seg)) {
        exactNameSegmentHit = seg;
        break;
      }
    }

    if (hits.length >= 2 || exactNameSegmentHit !== null) {
      const reasons = hits.map((h) => `signal:${h}`);
      if (exactNameSegmentHit && !hits.includes(exactNameSegmentHit)) {
        reasons.push(`path:${exactNameSegmentHit}`);
      }
      results.push({
        skill,
        confidence: "heuristic",
        score: hits.length * 10 + (exactNameSegmentHit ? 15 : 0),
        reasons,
      });
    }
  }

  results.sort((a, b) => {
    if (a.confidence !== b.confidence) {
      return a.confidence === "explicit" ? -1 : 1;
    }
    if (a.score !== b.score) return b.score - a.score;
    return a.skill.name.localeCompare(b.skill.name);
  });

  return results;
}

const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;

function stripCodeFromInput(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const match = FENCE_LINE_RE.exec(line);
    if (match) {
      const marker = match[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (!inFence) {
      // Replace inline code spans with spaces to preserve boundaries
      out.push(line.replace(/`[^`]*`/g, " "));
    }
  }
  return out.join("\n");
}

/**
 * Extract explicit `$<skill-name>` mentions from user input text.
 * Skips fenced/inline code, respects word boundaries, and only returns skills
 * where `userInvocable !== false`.
 */
export function extractExplicitSkillMentions(
  inputText: string,
  skills: RepoSkillMeta[],
): string[] {
  if (!inputText || skills.length === 0) return [];

  const invocableByLower = new Map<string, string>();
  for (const skill of skills) {
    if (skill.userInvocable === false) continue;
    invocableByLower.set(skill.name.toLowerCase(), skill.name);
  }
  if (invocableByLower.size === 0) return [];

  const cleaned = stripCodeFromInput(inputText);
  const re = /(?:^|[\s([{"'`,;:])\$([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  const seen = new Set<string>();
  const matched: string[] = [];

  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const rawName = (m[1] ?? "").replace(/[.,;:!?)]+$/, "");
    if (!rawName) continue;
    const canonical = invocableByLower.get(rawName.toLowerCase());
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      matched.push(canonical);
    }
  }

  return matched;
}

/**
 * Detect if a `read_file` call directly targeted a known `SKILL.md`,
 * nested instruction file, or path-scoped rule file so the runtime can
 * close the tracking loop without re-injecting it.
 */
export function detectDirectContextFileRead(
  index: RepoContextIndex | null,
  filePath: string,
): { skillName?: string; instructionPath?: string } {
  if (!index) return {};
  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return {};

  for (const skill of index.skills) {
    if (skill.skillFile === norm) {
      return { skillName: skill.name };
    }
  }
  for (const entry of index.nestedInstructions) {
    if (entry.path === norm) {
      return { instructionPath: entry.path };
    }
  }
  for (const rule of index.pathScopedRules) {
    if (rule.path === norm) {
      return { instructionPath: rule.path };
    }
  }

  return {};
}
