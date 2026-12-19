import { describe, expect, test } from "bun:test";
import {
  DEFAULT_ATTACHMENTS_DIR,
  DEFAULT_REPO_DIR,
  isVirtualAttachmentPath,
  resolveReadableSandboxPath,
  resolveRepoPath,
  shellQuote,
} from "../src/types";

describe("resolveRepoPath", () => {
  test("resolves normal relative paths inside repoDir", () => {
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "src/index.ts")).toBe(
      "/home/user/repo/src/index.ts"
    );
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "a/b/../c/file.ts")).toBe(
      "/home/user/repo/a/c/file.ts"
    );
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "  src/app/page.tsx  ")).toBe(
      "/home/user/repo/src/app/page.tsx"
    );
  });

  test("resolves empty, dot, and dot-slash paths to normalized repo root", () => {
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "")).toBe("/home/user/repo");
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "   ")).toBe("/home/user/repo");
    expect(resolveRepoPath(DEFAULT_REPO_DIR, ".")).toBe("/home/user/repo");
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "./")).toBe("/home/user/repo");
    expect(resolveRepoPath("/home/user/repo/", ".")).toBe("/home/user/repo");
  });

  test("normalizes backslashes to POSIX forward slashes", () => {
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "src\\lib\\utils.ts")).toBe(
      "/home/user/repo/src/lib/utils.ts"
    );
    expect(resolveRepoPath(DEFAULT_REPO_DIR, ".\\README.md")).toBe(
      "/home/user/repo/README.md"
    );
  });

  test("allows absolute paths strictly inside repoDir", () => {
    expect(resolveRepoPath(DEFAULT_REPO_DIR, "/home/user/repo")).toBe(
      "/home/user/repo"
    );
    expect(
      resolveRepoPath(DEFAULT_REPO_DIR, "/home/user/repo/packages/core/a.ts")
    ).toBe("/home/user/repo/packages/core/a.ts");
  });

  test("rejects parent directory traversal outside repoDir", () => {
    expect(() => resolveRepoPath(DEFAULT_REPO_DIR, "../etc/passwd")).toThrow(
      /路径越界/
    );
    expect(() =>
      resolveRepoPath(DEFAULT_REPO_DIR, "src/../../outside.txt")
    ).toThrow(/路径越界/);
    expect(() =>
      resolveRepoPath(DEFAULT_REPO_DIR, "..\\secret.env")
    ).toThrow(/路径越界/);
  });

  test("rejects absolute paths outside repoDir", () => {
    expect(() => resolveRepoPath(DEFAULT_REPO_DIR, "/etc/passwd")).toThrow(
      /路径越界/
    );
    expect(() =>
      resolveRepoPath(DEFAULT_REPO_DIR, "/home/user/.cloudforge/attachments/a.png")
    ).toThrow(/路径越界/);
  });

  test("rejects sibling directory prefix confusion attacks", () => {
    expect(() =>
      resolveRepoPath(DEFAULT_REPO_DIR, "/home/user/repo-evil/a.ts")
    ).toThrow(/路径越界/);
    expect(() =>
      resolveRepoPath(DEFAULT_REPO_DIR, "../repo-evil/a.ts")
    ).toThrow(/路径越界/);
  });
});

describe("isVirtualAttachmentPath", () => {
  test("recognizes virtual and absolute attachment paths", () => {
    expect(isVirtualAttachmentPath(".attachments")).toBe(true);
    expect(isVirtualAttachmentPath("./.attachments")).toBe(true);
    expect(isVirtualAttachmentPath(".attachments/spec.pdf")).toBe(true);
    expect(isVirtualAttachmentPath("./.attachments/nested/img.png")).toBe(true);
    expect(isVirtualAttachmentPath(".attachments\\notes.txt")).toBe(true);
    expect(isVirtualAttachmentPath(DEFAULT_ATTACHMENTS_DIR)).toBe(true);
    expect(isVirtualAttachmentPath(`${DEFAULT_ATTACHMENTS_DIR}/a.pdf`)).toBe(
      true
    );
  });

  test("returns false for regular repo files and similar prefixes", () => {
    expect(isVirtualAttachmentPath("src/index.ts")).toBe(false);
    expect(isVirtualAttachmentPath(".attachments-backup/a.txt")).toBe(false);
    expect(isVirtualAttachmentPath("./.attachments2/a.txt")).toBe(false);
    expect(isVirtualAttachmentPath("/home/user/repo/.attachments-fake")).toBe(
      false
    );
  });
});

describe("resolveReadableSandboxPath", () => {
  test("resolves .attachments root and nested files to attachmentsDir", () => {
    expect(resolveReadableSandboxPath(DEFAULT_REPO_DIR, ".attachments")).toEqual(
      {
        absPath: DEFAULT_ATTACHMENTS_DIR,
        isAttachment: true,
      }
    );
    expect(
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, "./.attachments")
    ).toEqual({
      absPath: DEFAULT_ATTACHMENTS_DIR,
      isAttachment: true,
    });
    expect(
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, ".attachments/doc.pdf")
    ).toEqual({
      absPath: `${DEFAULT_ATTACHMENTS_DIR}/doc.pdf`,
      isAttachment: true,
    });
    expect(
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, "./.attachments/sub/file.txt")
    ).toEqual({
      absPath: `${DEFAULT_ATTACHMENTS_DIR}/sub/file.txt`,
      isAttachment: true,
    });
    expect(
      resolveReadableSandboxPath(
        DEFAULT_REPO_DIR,
        `${DEFAULT_ATTACHMENTS_DIR}/a.bin`
      )
    ).toEqual({
      absPath: `${DEFAULT_ATTACHMENTS_DIR}/a.bin`,
      isAttachment: true,
    });
  });

  test("supports custom attachmentsDir", () => {
    const customDir = "/tmp/custom-attachments";
    expect(
      resolveReadableSandboxPath(
        DEFAULT_REPO_DIR,
        ".attachments/report.csv",
        customDir
      )
    ).toEqual({
      absPath: "/tmp/custom-attachments/report.csv",
      isAttachment: true,
    });
    expect(
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, customDir, customDir)
    ).toEqual({
      absPath: "/tmp/custom-attachments",
      isAttachment: true,
    });
  });

  test("blocks path traversal out of attachmentsDir", () => {
    expect(() =>
      resolveReadableSandboxPath(
        DEFAULT_REPO_DIR,
        ".attachments/../../etc/passwd"
      )
    ).toThrow(/路径越界/);
    expect(() =>
      resolveReadableSandboxPath(
        DEFAULT_REPO_DIR,
        "./.attachments/sub/../../../secret"
      )
    ).toThrow(/路径越界/);
    expect(() =>
      resolveReadableSandboxPath(
        DEFAULT_REPO_DIR,
        `${DEFAULT_ATTACHMENTS_DIR}/../attachments-evil/x`
      )
    ).toThrow(/路径越界/);
  });

  test("resolves regular repo files with isAttachment=false and rejects escapes", () => {
    expect(
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, "src/components/App.tsx")
    ).toEqual({
      absPath: "/home/user/repo/src/components/App.tsx",
      isAttachment: false,
    });
    expect(() =>
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, "../etc/passwd")
    ).toThrow(/路径越界/);
    expect(() =>
      resolveReadableSandboxPath(DEFAULT_REPO_DIR, "/home/user/repo-evil/a.ts")
    ).toThrow(/路径越界/);
  });
});

describe("shellQuote", () => {
  test("wraps plain text and strings with spaces in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
    expect(shellQuote("path with spaces/file.ts")).toBe(
      "'path with spaces/file.ts'"
    );
  });

  test("escapes embedded single quotes safely", () => {
    expect(shellQuote("it's ok")).toBe("'it'\\''s ok'");
    expect(shellQuote("'")).toBe("''\\'''");
  });

  test("neutralizes shell metacharacters inside single quotes", () => {
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
    expect(shellQuote("`whoami`")).toBe("'`whoami`'");
    expect(shellQuote("a; echo pwned && ls | cat")).toBe(
      "'a; echo pwned && ls | cat'"
    );
  });
});
