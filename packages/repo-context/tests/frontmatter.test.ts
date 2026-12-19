import { describe, expect, test } from "bun:test";
import {
  matchRepoGlob,
  normalizeGlobList,
  parseMarkdownFrontmatter,
} from "../src/frontmatter";

describe("parseMarkdownFrontmatter", () => {
  test("parses basic YAML scalars, quoted strings, booleans, and nested metadata", () => {
    const raw = [
      "---",
      "name: vercel-react-best-practices",
      'description: "React & Next.js optimization # not a comment"',
      "user-invocable: false",
      "disable-model-invocation: true",
      "license: 'MIT'",
      "metadata:",
      "  author: vercel",
      '  version: "1.0.0"',
      "  tags:",
      "    - react",
      "    - nextjs",
      "---",
      "",
      "# Title",
      "Body line.",
    ].join("\n");

    const parsed = parseMarkdownFrontmatter(raw);
    expect(parsed.data.name).toBe("vercel-react-best-practices");
    expect(parsed.data.description).toBe(
      "React & Next.js optimization # not a comment",
    );
    expect(parsed.data["user-invocable"]).toBe(false);
    expect(parsed.data["disable-model-invocation"]).toBe(true);
    expect(parsed.data.license).toBe("MIT");
    expect(parsed.data.metadata).toEqual({
      author: "vercel",
      version: "1.0.0",
      tags: ["react", "nextjs"],
    });
    expect(parsed.body).toBe("# Title\nBody line.");
  });

  test("handles CRLF, BOM, folded (>), literal (|), and array styles", () => {
    const raw =
      "\uFEFF---\r\n" +
      "summary: >\r\n" +
      "  First line\r\n" +
      "  second line\r\n" +
      "notes: |\r\n" +
      "  alpha\r\n" +
      "  beta\r\n" +
      'paths: ["src/**/*.{ts,tsx}", "apps/web/**/*.tsx"]\r\n' +
      "globs:\r\n" +
      "  - '*.css'\r\n" +
      "  - 'drizzle/**/*.sql'\r\n" +
      "---\r\n\r\n" +
      "Content here";

    const parsed = parseMarkdownFrontmatter(raw);
    expect(parsed.data.summary).toBe("First line second line");
    expect(parsed.data.notes).toBe("alpha\nbeta");
    expect(parsed.data.paths).toEqual([
      "src/**/*.{ts,tsx}",
      "apps/web/**/*.tsx",
    ]);
    expect(parsed.data.globs).toEqual(["*.css", "drizzle/**/*.sql"]);
    expect(parsed.body).toBe("Content here");
  });

  test("handles missing, unclosed, or malformed frontmatter gracefully without throwing", () => {
    expect(parseMarkdownFrontmatter("# No frontmatter\nhello")).toEqual({
      data: {},
      body: "# No frontmatter\nhello",
    });

    const unclosed = "---\nname: broken\nbody without close";
    expect(parseMarkdownFrontmatter(unclosed)).toEqual({
      data: {},
      body: unclosed,
    });

    const malformed = "---\n: : : bad line\nvalid: ok\n  orphan: ignored\n---\nBody";
    const parsed = parseMarkdownFrontmatter(malformed);
    expect(parsed.data.valid).toBe("ok");
    expect(parsed.body).toBe("Body");
  });
});

describe("normalizeGlobList", () => {
  test("preserves brace groups in comma-separated strings", () => {
    expect(normalizeGlobList("src/**/*.{ts,tsx}, *.css, drizzle/**/*.sql")).toEqual([
      "src/**/*.{ts,tsx}",
      "*.css",
      "drizzle/**/*.sql",
    ]);
    expect(normalizeGlobList(["  src/*.ts ", "", "apps/web/**"])).toEqual([
      "src/*.ts",
      "apps/web/**",
    ]);
    expect(normalizeGlobList(undefined)).toEqual([]);
  });
});

describe("matchRepoGlob", () => {
  test("supports **, *, ?, braces, leading ./, and basename-only patterns", () => {
    expect(matchRepoGlob("apps/web/src/components/Button.tsx", "*.tsx")).toBe(true);
    expect(matchRepoGlob("apps/web/src/components/Button.ts", "*.tsx")).toBe(false);
    expect(matchRepoGlob("./apps/web/src/app/page.tsx", "apps/web/**/*.{ts,tsx}")).toBe(true);
    expect(matchRepoGlob("apps/web/page.tsx", "apps/web/**/*.tsx")).toBe(true);
    expect(matchRepoGlob("src/lib/a.ts", "src/**/?.ts")).toBe(true);
    expect(matchRepoGlob("src/lib/ab.ts", "src/**/?.ts")).toBe(false);
    expect(matchRepoGlob("drizzle/0001_init.sql", "drizzle/*.sql")).toBe(true);
    expect(matchRepoGlob("packages/db/drizzle/0001_init.sql", "drizzle/*.sql")).toBe(false);
    expect(matchRepoGlob("packages/db/drizzle/0001_init.sql", "**/drizzle/*.sql")).toBe(true);
  });
});
