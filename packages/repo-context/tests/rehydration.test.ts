import { describe, expect, it } from "bun:test";
import {
  formatRehydratedRepoContextMessage,
  REPO_CONTEXT_REMINDER_OPEN,
  type RepoContextIndex,
} from "../src";

describe("formatRehydratedRepoContextMessage", () => {
  it("returns empty string when index and digest are both absent", () => {
    expect(
      formatRehydratedRepoContextMessage({ index: null, rootDigest: "" }),
    ).toBe("");
  });

  it("formats root digest, loaded skills, available skills and nested-rule reset notice", () => {
    const index: RepoContextIndex = {
      version: 1,
      discoveredAt: "2026-06-01T00:00:00.000Z",
      rootInstructions: [
        {
          path: "AGENTS.md",
          kind: "agents",
          charCount: 1200,
          includedChars: 1200,
          truncated: false,
          importedPaths: [],
        },
      ],
      nestedInstructions: [
        { path: "apps/web/AGENTS.md", dir: "apps/web", kind: "agents" },
      ],
      pathScopedRules: [],
      skills: [
        {
          name: "vercel-react-best-practices",
          description: "React & Next.js optimization rules",
          source: "agents",
          skillDir: ".agents/skills/vercel-react-best-practices",
          skillFile: ".agents/skills/vercel-react-best-practices/SKILL.md",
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

    const output = formatRehydratedRepoContextMessage({
      index,
      rootDigest: "Follow strict TypeScript and Bun workspace conventions.",
      loadedSkills: ["vercel-react-best-practices"],
    });

    expect(output).toContain(REPO_CONTEXT_REMINDER_OPEN);
    expect(output).toContain("Follow strict TypeScript");
    expect(output).toContain("vercel-react-best-practices");
    expect(output).toContain("此前已加载的 Skills");
    expect(output).toContain("压缩已重置路径注入状态");
  });
});
