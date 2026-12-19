import { describe, expect, test } from "bun:test";
import {
  REPO_CONTEXT_REMINDER_CLOSE,
  REPO_CONTEXT_REMINDER_OPEN,
  stripRepoContextReminders,
} from "../src/prompt-formatter";
import { applyFileToolRepoContext } from "../src/runtime-hook";
import type { RepoContextAdapter, RepoContextIndex } from "../src/types";

const files: Record<string, string> = {
  "apps/web/AGENTS.md": "# Web Rule\nUse Zustand selectors.",
  ".claude/rules/sql.md": "# SQL Rule\nNever drop columns blindly.",
  ".agents/skills/db-safety/SKILL.md":
    "---\nname: db-safety\ndescription: Postgres migration safety\nglobs: ['drizzle/**/*.sql']\n---\n# DB Safety Checklist\nAlways backup before ALTER.",
  ".agents/skills/react-perf/SKILL.md":
    "---\nname: react-perf\ndescription: React and Next.js component rendering best practices\n---\n# React Perf\nUse memoization carefully.",
};

const adapter: RepoContextAdapter = {
  rootDir: "/repo",
  readFile: async (p) => {
    // Small async delay to test real concurrent Promise.all race safety
    await Promise.resolve();
    return files[p] ?? null;
  },
};

const index: RepoContextIndex = {
  version: 1,
  discoveredAt: "2026-01-01T00:00:00.000Z",
  rootInstructions: [],
  nestedInstructions: [
    { path: "apps/web/AGENTS.md", dir: "apps/web", kind: "agents" },
  ],
  pathScopedRules: [
    {
      path: ".claude/rules/sql.md",
      description: "SQL safety",
      globs: ["drizzle/**/*.sql"],
    },
  ],
  skills: [
    {
      name: "db-safety",
      description: "Postgres migration safety",
      skillFile: ".agents/skills/db-safety/SKILL.md",
      skillDir: ".agents/skills/db-safety",
      source: "agents",
      globs: ["drizzle/**/*.sql"],
      userInvocable: true,
      disableModelInvocation: false,
      supportingDirs: [],
      supportingFileCount: 0,
    },
    {
      name: "react-perf",
      description: "React and Next.js component rendering best practices",
      skillFile: ".agents/skills/react-perf/SKILL.md",
      skillDir: ".agents/skills/react-perf",
      source: "agents",
      globs: [],
      userInvocable: true,
      disableModelInvocation: false,
      supportingDirs: [],
      supportingFileCount: 0,
    },
  ],
  skillCatalogTruncated: false,
  warnings: [],
};

describe("applyFileToolRepoContext", () => {
  test("read_file emits proactive skill reminder and loads nested instructions", async () => {
    const res = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "read_file",
      filePath: "apps/web/src/components/App.tsx",
    });

    expect(res.indexStale).toBe(false);
    expect(res.newlyInjectedPaths).toEqual(["apps/web/AGENTS.md"]);
    expect(res.newlyHintedSkills).toEqual(["react-perf"]);
    expect(res.newlyLoadedSkills).toEqual([]);
    expect(res.reminder).toContain(REPO_CONTEXT_REMINDER_OPEN);
    expect(res.reminder).toContain("Use Zustand selectors.");
    expect(res.reminder).toContain("<skill-reminder>");
    expect(res.reminder).toContain("load_skill");
  });

  test("edit_file auto-loads explicit-glob skill and even fires after a prior read_file hint", async () => {
    const claimedPaths = new Set<string>();
    const claimedSkills = new Set<string>();

    const readRes = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "read_file",
      filePath: "drizzle/0001_init.sql",
      claimedPaths,
      claimedSkills,
    });
    expect(readRes.newlyHintedSkills).toEqual(["db-safety"]);
    expect(readRes.newlyLoadedSkills).toEqual([]);

    const editRes = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "edit_file",
      filePath: "drizzle/0001_init.sql",
      claimedPaths,
      claimedSkills,
    });
    // SQL rule was already injected during read_file
    expect(editRes.newlyInjectedPaths).toEqual([]);
    // Explicit-glob skill still auto-loads on edit!
    expect(editRes.newlyLoadedSkills).toEqual(["db-safety"]);
    expect(editRes.reminder).toContain("Always backup before ALTER.");
  });

  test("write_file emits one-time heuristic self-check reminder", async () => {
    const first = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "write_file",
      filePath: "apps/web/src/components/Card.tsx",
    });
    expect(first.newlyHintedSkills).toEqual(["react-perf"]);
    expect(first.reminder).toContain("修改后规范自检提醒");

    const second = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "write_file",
      filePath: "apps/web/src/components/Modal.tsx",
      alreadyInjectedPaths: first.newlyInjectedPaths,
      hintedSkills: first.newlyHintedSkills,
    });
    expect(second.newlyHintedSkills).toEqual([]);
    expect(second.reminder).toBe("");
  });

  test("direct read_file of SKILL.md closes tracking loop and edit marks indexStale", async () => {
    const directRead = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "read_file",
      filePath: ".agents/skills/db-safety/SKILL.md",
    });
    expect(directRead.directSkillRead).toBe("db-safety");
    expect(directRead.newlyLoadedSkills).toContain("db-safety");

    const directEdit = await applyFileToolRepoContext({
      adapter,
      index,
      toolName: "edit_file",
      filePath: "apps/web/AGENTS.md",
    });
    expect(directEdit.indexStale).toBe(true);
  });

  test("concurrent Promise.all calls share claimedPaths/claimedSkills with zero duplicate injections", async () => {
    const claimedPaths = new Set<string>();
    const claimedSkills = new Set<string>();

    const [a, b] = await Promise.all([
      applyFileToolRepoContext({
        adapter,
        index,
        toolName: "edit_file",
        filePath: "drizzle/0001_a.sql",
        claimedPaths,
        claimedSkills,
      }),
      applyFileToolRepoContext({
        adapter,
        index,
        toolName: "edit_file",
        filePath: "drizzle/0002_b.sql",
        claimedPaths,
        claimedSkills,
      }),
    ]);

    const injectedAll = [...a.newlyInjectedPaths, ...b.newlyInjectedPaths];
    const loadedAll = [...a.newlyLoadedSkills, ...b.newlyLoadedSkills];
    expect(injectedAll).toEqual([".claude/rules/sql.md"]);
    expect(loadedAll).toEqual(["db-safety"]);
  });

  test("stripRepoContextReminders removes only CloudForge reminder blocks", () => {
    const text = [
      "User result before",
      `${REPO_CONTEXT_REMINDER_OPEN}\nSecret reminder\n${REPO_CONTEXT_REMINDER_CLOSE}`,
      "User result after",
    ].join("\n\n");

    expect(stripRepoContextReminders(text)).toBe(
      "User result before\n\nUser result after",
    );
  });
});
