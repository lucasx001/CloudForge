import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { discoverRepoContext } from "../src/discovery";
import { createNodeFsRepoAdapter } from "../src/node";
import { loadSkillDocument } from "../src/skill-loader";

const repoRoot = path.resolve(import.meta.dir, "../../..");

describe("real CloudForge repository integration", () => {
  test("discovers AGENTS.md + CLAUDE.md with @AGENTS.md dedup and vercel-react-best-practices without polluting nestedInstructions", async () => {
    const adapter = createNodeFsRepoAdapter(repoRoot);
    const result = await discoverRepoContext(adapter);

    const rootPaths = result.index.rootInstructions.map((d) => d.path);
    expect(rootPaths).toContain("AGENTS.md");
    expect(rootPaths).toContain("CLAUDE.md");

    const claudeDoc = result.rootInstructionDocs.find(
      (d) => d.path === "CLAUDE.md",
    );
    expect(claudeDoc).toBeDefined();
    expect(claudeDoc!.importedPaths).toContain("AGENTS.md");
    expect(claudeDoc!.content).toContain("<!-- @AGENTS.md 已加载于上方 -->");

    // Critical P0 check: skill-internal AGENTS.md must NOT be listed as nested project instruction
    const nestedPaths = result.index.nestedInstructions.map((n) => n.path);
    expect(
      nestedPaths.some((p) =>
        p.includes(".agents/skills/vercel-react-best-practices/AGENTS.md"),
      ),
    ).toBe(false);

    // Skill discovered with supporting rules directory
    const reactSkill = result.index.skills.find(
      (s) => s.name === "vercel-react-best-practices",
    );
    expect(reactSkill).toBeDefined();
    expect(reactSkill!.source).toBe("agents");
    expect(reactSkill!.supportingDirs).toContain("rules");
    expect(reactSkill!.supportingFileCount).toBeGreaterThan(0);

    // Level 2: load SKILL.md
    const l2 = await loadSkillDocument(adapter, result.index, {
      name: "vercel-react-best-practices",
    });
    expect(l2.found).toBe(true);
    if (l2.found) {
      expect(l2.mode).toBe("skill");
      expect(l2.content).toContain("Vercel React Best Practices");
      expect(l2.supportingFiles).toContain("rules/async-parallel.md");
    }

    // Level 3: load rules/async-parallel.md
    const l3 = await loadSkillDocument(adapter, result.index, {
      name: "vercel-react-best-practices",
      reference: "rules/async-parallel.md",
    });
    expect(l3.found).toBe(true);
    if (l3.found) {
      expect(l3.mode).toBe("reference");
      expect(l3.content.length).toBeGreaterThan(0);
    }
  });
});
