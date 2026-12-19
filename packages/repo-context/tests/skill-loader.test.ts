import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverRepoContext } from "../src/discovery";
import { createNodeFsRepoAdapter } from "../src/node";
import { loadSkillDocument, resolveSkillByQuery } from "../src/skill-loader";

const tempDirs: string[] = [];

async function makeTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-skill-loader-"));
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

describe("skill-loader", () => {
  test("resolves skill by exact, case-insensitive, slug, dirname, and relative path", async () => {
    const dir = await makeTempRepo({
      ".agents/skills/my-react-guide/SKILL.md": [
        "---",
        "name: ReactGuide",
        "description: React optimization tips",
        "---",
        "# React Guide Body",
        "Always memoize expensive trees.",
      ].join("\n"),
      ".agents/skills/my-react-guide/rules/async.md": "# Async Rule\nUse Promise.all.",
      "secret.txt": "TOP SECRET OUTSIDE SKILL",
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const { index } = await discoverRepoContext(adapter);

    expect(resolveSkillByQuery(index, "ReactGuide")?.name).toBe("ReactGuide");
    expect(resolveSkillByQuery(index, "reactguide")?.name).toBe("ReactGuide");
    expect(resolveSkillByQuery(index, "$ReactGuide")?.name).toBe("ReactGuide");
    expect(resolveSkillByQuery(index, "my_react_guide")?.name).toBe("ReactGuide");
    expect(
      resolveSkillByQuery(index, ".agents/skills/my-react-guide/SKILL.md")?.name,
    ).toBe("ReactGuide");
  });

  test("loads Level-2 SKILL.md body (frontmatter stripped) and Level-3 reference safely", async () => {
    const dir = await makeTempRepo({
      ".agents/skills/my-react-guide/SKILL.md": [
        "---",
        "name: my-react-guide",
        "description: React optimization tips",
        "---",
        "# Body Title",
        "Main instructions.",
      ].join("\n"),
      ".agents/skills/my-react-guide/rules/async.md": "# Async Rule\nUse Promise.all.",
      "secret.txt": "OUTSIDE SKILL",
    });

    const adapter = createNodeFsRepoAdapter(dir);
    const { index } = await discoverRepoContext(adapter);

    const l2 = await loadSkillDocument(adapter, index, { name: "my-react-guide" });
    expect(l2.found).toBe(true);
    if (l2.found) {
      expect(l2.mode).toBe("skill");
      expect(l2.content).toContain("# Body Title");
      expect(l2.content).not.toContain("description: React optimization tips");
      expect(l2.supportingFiles).toEqual(["rules/async.md"]);
    }

    const l3 = await loadSkillDocument(adapter, index, {
      name: "my-react-guide",
      reference: "rules/async.md",
    });
    expect(l3.found).toBe(true);
    if (l3.found) {
      expect(l3.mode).toBe("reference");
      expect(l3.content).toContain("Use Promise.all.");
    }

    // Traversal attack MUST be blocked!
    const traversal = await loadSkillDocument(adapter, index, {
      name: "my-react-guide",
      reference: "../../../secret.txt",
    });
    expect(traversal.found).toBe(false);
    if (!traversal.found) {
      expect(traversal.error).toContain("越界");
    }

    // Unknown skill returns available list for model self-correction
    const unknown = await loadSkillDocument(adapter, index, { name: "nope" });
    expect(unknown.found).toBe(false);
    if (!unknown.found) {
      expect(unknown.availableSkills).toEqual(["my-react-guide"]);
    }
  });
});
