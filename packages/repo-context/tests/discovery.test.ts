import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverRepoContext } from "../src/discovery";
import { createNodeFsRepoAdapter } from "../src/node";
import { formatInitialRepoContextMessage } from "../src/prompt-formatter";
import type { RepoContextAdapter } from "../src/types";

const tempDirs: string[] = [];

async function makeTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-repo-ctx-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  return dir;
}

afterAll(async () => {
  await Promise.all(
    tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("discoverRepoContext", () => {
  test("expands @import recursively, prevents cycles, skips code blocks & emails, and deduplicates against AGENTS.md", async () => {
    const dir = await makeTempRepo({
      "AGENTS.md": "# Root AGENTS\nFollow strict TypeScript.",
      "CLAUDE.md": [
        "# CLAUDE",
        "@AGENTS.md",
        "@docs/extra.md",
        "Email contact: dev@example.com",
        "Inline code: `@docs/ignored.md`",
        "Scoped package: @langchain/langgraph",
        "```md",
        "@docs/ignored.md",
        "```",
      ].join("\n"),
      "docs/extra.md": "Extra guide line.\n@cycle.md",
      "docs/cycle.md": "Cycle guide.\n@extra.md",
      "docs/ignored.md": "SHOULD NOT BE EXPANDED",
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const result = await discoverRepoContext(adapter);

    const claudeDoc = result.rootInstructionDocs.find((d) => d.path === "CLAUDE.md");
    expect(claudeDoc).toBeDefined();
    expect(claudeDoc!.content).toContain("<!-- @AGENTS.md 已加载于上方 -->");
    expect(claudeDoc!.content).toContain("Extra guide line.");
    expect(claudeDoc!.content).toContain("Cycle guide.");
    expect(claudeDoc!.content).toContain("<!-- @extra.md 已加载于上方 -->");
    expect(claudeDoc!.content).not.toContain("SHOULD NOT BE EXPANDED");
    expect(claudeDoc!.content).toContain("dev@example.com");
    expect(claudeDoc!.content).toContain("@langchain/langgraph");
    expect(claudeDoc!.importedPaths).toContain("AGENTS.md");
    expect(claudeDoc!.importedPaths).toContain("docs/extra.md");
    expect(claudeDoc!.importedPaths).toContain("docs/cycle.md");
  });

  test("allocates 32KB root budget fairly so huge AGENTS.md never starves smaller CLAUDE.md", async () => {
    const bigAgents = "# AGENTS\n" + "A".repeat(34_000) + "\nTAIL_MARKER";
    const smallClaude = "# CLAUDE\n" + "C".repeat(3_800) + "\nCLAUDE_END";
    const dir = await makeTempRepo({
      "AGENTS.md": bigAgents,
      "CLAUDE.md": smallClaude,
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const result = await discoverRepoContext(adapter, { maxRootChars: 32_000 });

    const agentsDoc = result.rootInstructionDocs.find((d) => d.path === "AGENTS.md")!;
    const claudeDoc = result.rootInstructionDocs.find((d) => d.path === "CLAUDE.md")!;

    expect(claudeDoc.truncated).toBe(false);
    expect(claudeDoc.content).toContain("CLAUDE_END");
    expect(agentsDoc.truncated).toBe(true);
    expect(agentsDoc.content).toContain("read_file");
    expect(agentsDoc.content).toContain("TAIL_MARKER");
    expect(agentsDoc.includedChars + claudeDoc.includedChars).toBeLessThanOrEqual(
      32_000,
    );
  });

  test("prunes skill directories from nested instructions while discovering real nested AGENTS.md", async () => {
    const dir = await makeTempRepo({
      "AGENTS.md": "# Root",
      "apps/web/AGENTS.md": "# Web nested rule",
      "node_modules/pkg/AGENTS.md": "# Should be pruned",
      ".agents/skills/my-react/SKILL.md": [
        "---",
        "name: my-react",
        "description: React best practices",
        "---",
        "# Skill",
      ].join("\n"),
      ".agents/skills/my-react/AGENTS.md": "# Compiled skill doc - NOT nested",
      ".agents/skills/my-react/rules/async.md": "# Rule",
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const result = await discoverRepoContext(adapter);

    const nestedPaths = result.index.nestedInstructions.map((n) => n.path);
    expect(nestedPaths).toEqual(["apps/web/AGENTS.md"]);
    expect(result.index.skills.map((s) => s.name)).toEqual(["my-react"]);
    expect(result.index.skills[0]!.supportingDirs).toContain("rules");
    expect(result.index.skills[0]!.supportingFileCount).toBe(2);
  });

  test("deduplicates skills across source dirs using priority order and realPath", async () => {
    const dir = await makeTempRepo({
      ".agents/skills/shared-skill/SKILL.md":
        "---\nname: shared-skill\ndescription: From agents\n---\nBody",
      ".claude/skills/shared-skill/SKILL.md":
        "---\nname: shared-skill\ndescription: From claude\n---\nBody",
      ".cursor/skills/cursor-only/SKILL.md":
        "---\nname: cursor-only\ndescription: From cursor\n---\nBody",
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const defaultResult = await discoverRepoContext(adapter);
    const sharedDefault = defaultResult.index.skills.find(
      (s) => s.name === "shared-skill",
    )!;
    expect(sharedDefault.source).toBe("agents");
    expect(sharedDefault.description).toBe("From agents");

    const claudeFirst = await discoverRepoContext(adapter, {
      skillSourcePriority: ["claude", "agents", "codex", "cursor"],
    });
    const sharedClaude = claudeFirst.index.skills.find(
      (s) => s.name === "shared-skill",
    )!;
    expect(sharedClaude.source).toBe("claude");
    expect(sharedClaude.description).toBe("From claude");

    // Also test symlink realPath dedup if OS permits symlink creation
    const linkTarget = path.join(dir, ".agents/skills/shared-skill");
    const linkPath = path.join(dir, ".codex/skills/aliased-link");
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    let symlinkCreated = false;
    try {
      await fs.symlink(linkTarget, linkPath, "dir");
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / admin may disallow symlinks
    }
    if (symlinkCreated) {
      const withLink = await discoverRepoContext(adapter);
      expect(
        withLink.index.skills.filter((s) => s.source === "codex"),
      ).toHaveLength(0);
    }
  });

  test("supports case-insensitive root fallback (Agents.md)", async () => {
    const dir = await makeTempRepo({
      "Agents.md": "# Mixed case root instruction",
    });
    const adapter = createNodeFsRepoAdapter(dir);
    const result = await discoverRepoContext(adapter);
    expect(result.index.rootInstructions).toHaveLength(1);
    expect(result.index.rootInstructions[0]!.path).toBe("Agents.md");
    expect(result.rootInstructionDocs[0]!.content).toContain("Mixed case");
  });

  test("empty repository produces silent empty promptBlock and message", async () => {
    const dir = await makeTempRepo({
      "src/index.ts": "export const x = 1;\n",
    });
    const adapter = createNodeFsRepoAdapter(dir);
    const result = await discoverRepoContext(adapter);

    expect(result.index.rootInstructions).toHaveLength(0);
    expect(result.index.nestedInstructions).toHaveLength(0);
    expect(result.index.pathScopedRules).toHaveLength(0);
    expect(result.index.skills).toHaveLength(0);
    expect(result.promptBlock).toBe("");
    expect(formatInitialRepoContextMessage(result)).toBe("");
  });

  test("exec fast-path parses combined sh/find output identically to FS fallback", async () => {
    const files: Record<string, string> = {
      "AGENTS.md": "# FastPath AGENTS",
      ".claude/rules/ts.md":
        "---\ndescription: TS rule\npaths:\n  - '**/*.ts'\n---\nUse strict types.",
      ".agents/skills/db-guide/SKILL.md":
        "---\nname: db-guide\ndescription: Postgres schema rules\nglobs: ['drizzle/*.sql']\n---\n# DB",
    };

    const execStdout = [
      "===CF_ROOT===",
      "AGENTS.md",
      "package.json",
      "===CF_CLAUDE_DIR===",
      "===CF_NESTED===",
      "./apps/web/AGENTS.md",
      "./.agents/skills/db-guide/AGENTS.md",
      "===CF_RULES===",
      "===CF_RULE_FILE:./.claude/rules/ts.md===",
      files[".claude/rules/ts.md"],
      "===CF_CONTENT_END===",
      "===CF_SKILLS===",
      "===CF_SKILL_FILE:agents|./.agents/skills/db-guide/SKILL.md|/repo/.agents/skills/db-guide/SKILL.md|references|3===",
      files[".agents/skills/db-guide/SKILL.md"],
      "===CF_CONTENT_END===",
      "===CF_END===",
    ].join("\n");

    const adapter: RepoContextAdapter = {
      rootDir: "/repo",
      readFile: async (p) => files[p] ?? null,
      exec: async () => ({ stdout: execStdout, stderr: "", exitCode: 0 }),
    };

    const result = await discoverRepoContext(adapter);
    expect(result.index.rootInstructions.map((r) => r.path)).toEqual(["AGENTS.md"]);
    expect(result.index.nestedInstructions.map((n) => n.path)).toEqual([
      "apps/web/AGENTS.md",
    ]);
    expect(result.index.pathScopedRules).toHaveLength(1);
    expect(result.index.pathScopedRules[0]!.globs).toEqual(["**/*.ts"]);
    expect(result.index.skills).toHaveLength(1);
    expect(result.index.skills[0]!.name).toBe("db-guide");
    expect(result.index.skills[0]!.supportingDirs).toEqual(["references"]);
    expect(result.index.skills[0]!.supportingFileCount).toBe(2);
  });
});
