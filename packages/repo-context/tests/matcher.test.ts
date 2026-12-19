import { describe, expect, test } from "bun:test";
import {
  detectDirectContextFileRead,
  extractExplicitSkillMentions,
  matchNestedInstructionsForPath,
  matchPathScopedRulesForPath,
  matchRelevantSkillsForPath,
} from "../src/matcher";
import type { RepoContextIndex } from "../src/types";

const sampleIndex: RepoContextIndex = {
  version: 1,
  discoveredAt: "2026-01-01T00:00:00.000Z",
  rootInstructions: [
    {
      path: "AGENTS.md",
      kind: "agents",
      charCount: 100,
      includedChars: 100,
      truncated: false,
      importedPaths: [],
    },
  ],
  nestedInstructions: [
    { path: "apps/CLAUDE.md", dir: "apps", kind: "claude" },
    { path: "apps/web/AGENTS.md", dir: "apps/web", kind: "agents" },
    {
      path: "apps/web/AGENTS.override.md",
      dir: "apps/web",
      kind: "agents_override",
    },
    { path: "apps/web/CLAUDE.md", dir: "apps/web", kind: "claude" },
  ],
  pathScopedRules: [
    {
      path: ".claude/rules/react.md",
      description: "React components",
      globs: ["**/*.tsx"],
    },
    {
      path: ".claude/rules/sql.md",
      description: "SQL migrations",
      globs: ["drizzle/*.sql"],
    },
  ],
  skills: [
    {
      name: "vercel-react-best-practices",
      description:
        "React and Next.js performance optimization guidelines for components and rendering.",
      skillFile: ".agents/skills/vercel-react-best-practices/SKILL.md",
      skillDir: ".agents/skills/vercel-react-best-practices",
      source: "agents",
      globs: [],
      userInvocable: true,
      disableModelInvocation: false,
      supportingDirs: ["rules"],
      supportingFileCount: 60,
    },
    {
      name: "drizzle-migrations",
      description: "Database schema and SQL migration safety checklist.",
      skillFile: ".agents/skills/drizzle-migrations/SKILL.md",
      skillDir: ".agents/skills/drizzle-migrations",
      source: "agents",
      globs: ["drizzle/**/*.sql"],
      userInvocable: true,
      disableModelInvocation: false,
      supportingDirs: [],
      supportingFileCount: 0,
    },
    {
      name: "internal-only",
      description: "React component hidden internal skill",
      skillFile: ".agents/skills/internal-only/SKILL.md",
      skillDir: ".agents/skills/internal-only",
      source: "agents",
      globs: ["**/*.tsx"],
      userInvocable: false,
      disableModelInvocation: true,
      supportingDirs: [],
      supportingFileCount: 0,
    },
  ],
  skillCatalogTruncated: false,
  warnings: [],
};

describe("matchNestedInstructionsForPath", () => {
  test("walks ancestor directories root-to-leaf with agents -> agents_override -> claude order", () => {
    const matched = matchNestedInstructionsForPath(
      sampleIndex,
      "apps/web/src/components/Card.tsx",
    );
    expect(matched.map((m) => m.path)).toEqual([
      "apps/CLAUDE.md",
      "apps/web/AGENTS.md",
      "apps/web/AGENTS.override.md",
      "apps/web/CLAUDE.md",
    ]);

    const filtered = matchNestedInstructionsForPath(
      sampleIndex,
      "apps/web/src/components/Card.tsx",
      ["apps/CLAUDE.md", "apps/web/AGENTS.md"],
    );
    expect(filtered.map((m) => m.path)).toEqual([
      "apps/web/AGENTS.override.md",
      "apps/web/CLAUDE.md",
    ]);
  });

  test("returns empty for root-level files", () => {
    expect(matchNestedInstructionsForPath(sampleIndex, "README.md")).toEqual([]);
  });
});

describe("matchPathScopedRulesForPath", () => {
  test("matches glob patterns and skips already injected rules", () => {
    expect(
      matchPathScopedRulesForPath(sampleIndex, "apps/web/src/Button.tsx").map(
        (r) => r.path,
      ),
    ).toEqual([".claude/rules/react.md"]);
    expect(
      matchPathScopedRulesForPath(sampleIndex, "drizzle/0002_add_col.sql").map(
        (r) => r.path,
      ),
    ).toEqual([".claude/rules/sql.md"]);
    expect(
      matchPathScopedRulesForPath(
        sampleIndex,
        "drizzle/0002_add_col.sql",
        [".claude/rules/sql.md"],
      ),
    ).toEqual([]);
  });
});

describe("matchRelevantSkillsForPath", () => {
  test("matches heuristic React skill on .tsx and does NOT match scripts/reset-db.ts", () => {
    const tsxHits = matchRelevantSkillsForPath(
      sampleIndex,
      "apps/web/src/components/Header.tsx",
    );
    expect(tsxHits.map((h) => h.skill.name)).toEqual([
      "vercel-react-best-practices",
    ]);
    expect(tsxHits[0]!.confidence).toBe("heuristic");

    const scriptHits = matchRelevantSkillsForPath(
      sampleIndex,
      "scripts/reset-db.ts",
    );
    expect(scriptHits).toEqual([]);
  });

  test("matches explicit glob skill first and respects loaded/hinted/disableModelInvocation", () => {
    const sqlHits = matchRelevantSkillsForPath(
      sampleIndex,
      "drizzle/0003_idx.sql",
    );
    expect(sqlHits).toHaveLength(1);
    expect(sqlHits[0]!.skill.name).toBe("drizzle-migrations");
    expect(sqlHits[0]!.confidence).toBe("explicit");

    expect(
      matchRelevantSkillsForPath(sampleIndex, "drizzle/0003_idx.sql", {
        loadedSkills: ["drizzle-migrations"],
      }),
    ).toEqual([]);
  });
});

describe("extractExplicitSkillMentions", () => {
  test("extracts boundary-safe $skill mentions and ignores code blocks and non-user-invocable skills", () => {
    const input = [
      "Please apply $vercel-react-best-practices and ($drizzle-migrations).",
      "Ignore $internal-only and `$vercel-react-best-practices`.",
      "```bash",
      "$drizzle-migrations",
      "```",
      "And skip price$vercel-react-best-practices.",
    ].join("\n");

    const mentions = extractExplicitSkillMentions(input, sampleIndex.skills);
    expect(mentions).toEqual([
      "vercel-react-best-practices",
      "drizzle-migrations",
    ]);
  });
});

describe("detectDirectContextFileRead", () => {
  test("recognizes direct reads of SKILL.md, nested instructions, and rules", () => {
    expect(
      detectDirectContextFileRead(
        sampleIndex,
        ".agents/skills/vercel-react-best-practices/SKILL.md",
      ),
    ).toEqual({ skillName: "vercel-react-best-practices" });
    expect(
      detectDirectContextFileRead(sampleIndex, "apps/web/AGENTS.md"),
    ).toEqual({ instructionPath: "apps/web/AGENTS.md" });
    expect(
      detectDirectContextFileRead(sampleIndex, ".claude/rules/react.md"),
    ).toEqual({ instructionPath: ".claude/rules/react.md" });
    expect(detectDirectContextFileRead(sampleIndex, "src/index.ts")).toEqual({});
  });
});
