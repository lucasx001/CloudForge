import { afterEach, describe, expect, test } from "bun:test";
import {
  isSandboxNotFoundError,
  redactSecrets,
  resolveSandboxAutoPauseEnabled,
  resolveSandboxTimeoutMs,
  truncateOutput,
  truncateUnifiedDiffByFile,
} from "../src/types";

describe("truncateOutput", () => {
  test("returns text unchanged when under or equal to maxChars", () => {
    expect(truncateOutput("short text", 100)).toBe("short text");
    expect(truncateOutput("12345", 5)).toBe("12345");
  });

  test("truncates with 60/40 head/tail split and omitted character notice", () => {
    const head = "H".repeat(60);
    const middle = "M".repeat(50);
    const tail = "T".repeat(40);
    const input = `${head}${middle}${tail}`; // 150 chars

    const result = truncateOutput(input, 100);
    expect(result).toContain("H".repeat(60));
    expect(result).toContain("T".repeat(40));
    expect(result).toContain("[已省略 50 个字符]");
    expect(result).not.toContain("M");
    expect(result.startsWith("H".repeat(60))).toBe(true);
    expect(result.endsWith("T".repeat(40))).toBe(true);
  });

  test("treats Infinity, 0, and negative limits as unlimited", () => {
    const input = "x".repeat(500);
    expect(truncateOutput(input, Infinity)).toBe(input);
    expect(truncateOutput(input, 0)).toBe(input);
    expect(truncateOutput(input, -10)).toBe(input);
  });
});

describe("truncateUnifiedDiffByFile", () => {
  const fileA = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-oldA",
    "+newA",
    "",
  ].join("\n");

  const fileB = [
    "diff --git a/src/b.ts b/src/b.ts",
    "index 3333333..4444444 100644",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-oldB",
    "+newB",
    "",
  ].join("\n");

  const fileC = [
    "diff --git a/src/c.ts b/src/c.ts",
    "index 5555555..6666666 100644",
    "--- a/src/c.ts",
    "+++ b/src/c.ts",
    "@@ -1 +1 @@",
    "-oldC",
    "+newC",
    "",
  ].join("\n");

  test("returns diff unchanged when empty or under maxChars", () => {
    expect(truncateUnifiedDiffByFile("", 100)).toBe("");
    const full = `${fileA}${fileB}`;
    expect(truncateUnifiedDiffByFile(full, full.length)).toBe(full);
    expect(truncateUnifiedDiffByFile(full, full.length + 100)).toBe(full);
  });

  test("splits cleanly on diff --git file boundaries without corrupting hunks", () => {
    const full = `${fileA}${fileB}${fileC}`;
    const limit = fileA.length + fileB.length + 10;

    const truncated = truncateUnifiedDiffByFile(full, limit);
    expect(truncated).toContain("diff --git a/src/a.ts b/src/a.ts");
    expect(truncated).toContain("+newA");
    expect(truncated).toContain("diff --git a/src/b.ts b/src/b.ts");
    expect(truncated).toContain("+newB");
    expect(truncated).not.toContain("diff --git a/src/c.ts b/src/c.ts");
    expect(truncated).toBe(`${fileA}${fileB}`.trimEnd());
  });

  test("falls back to slicing when a single file section exceeds maxChars", () => {
    const hugeSingle = `${fileA}${"+line\n".repeat(100)}`;
    const truncated = truncateUnifiedDiffByFile(hugeSingle, 80);
    expect(truncated.length).toBe(80);
    expect(truncated).toBe(hugeSingle.slice(0, 80));
  });

  test("falls back to slicing when the first of multiple files exceeds maxChars", () => {
    const full = `${fileA}${fileB}`;
    const truncated = truncateUnifiedDiffByFile(full, 40);
    expect(truncated.length).toBe(40);
    expect(truncated).toBe(fileA.slice(0, 40));
  });
});

describe("redactSecrets", () => {
  test("redacts multiple secrets across all occurrences", () => {
    const text =
      "token=ghp_1234567890 again=ghp_1234567890 key=sk-abcdef123456";
    expect(redactSecrets(text, ["ghp_1234567890", "sk-abcdef123456"])).toBe(
      "token=***REDACTED*** again=***REDACTED*** key=***REDACTED***"
    );
  });

  test("ignores short (<6 chars) secrets", () => {
    const text = "word=abcde token=12345 exact=123456";
    expect(redactSecrets(text, ["abcde", "12345", "123456"])).toBe(
      "word=abcde token=12345 exact=***REDACTED***"
    );
  });

  test("ignores empty, whitespace-only, null, and undefined secrets", () => {
    const text = "hello world";
    expect(redactSecrets(text, ["", "   ", null, undefined])).toBe(
      "hello world"
    );
  });
});

describe("isSandboxNotFoundError", () => {
  test("detects known sandbox unavailable / timeout / not-found errors", () => {
    expect(isSandboxNotFoundError(new Error("HTTP 503 Service Unavailable"))).toBe(
      true
    );
    expect(
      isSandboxNotFoundError(new Error("[unavailable] upstream connect error"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("Sandbox was not found (id=sbx_1)"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("Sandbox not found on server"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(
        new Error("The sandbox was killed or reached its timeout.")
      )
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("Sandbox reached its timeout"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("Sandbox could not be reached"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("Connection to it was lost"))
    ).toBe(true);
    expect(
      isSandboxNotFoundError(new Error("找不到 threadId=abc 对应的云端沙箱会话"))
    ).toBe(true);

    const notFoundErr = new Error("missing");
    notFoundErr.name = "NotFoundError";
    expect(isSandboxNotFoundError(notFoundErr)).toBe(true);
  });

  test("returns false for unrelated errors", () => {
    expect(isSandboxNotFoundError(new Error("SyntaxError: unexpected token"))).toBe(
      false
    );
    expect(isSandboxNotFoundError(new Error("Permission denied"))).toBe(false);
    expect(isSandboxNotFoundError(new Error("ECONNRESET"))).toBe(false);
    expect(isSandboxNotFoundError(null)).toBe(false);
    expect(isSandboxNotFoundError(undefined)).toBe(false);
  });
});

describe("resolveSandboxTimeoutMs & resolveSandboxAutoPauseEnabled", () => {
  const originalTimeout = process.env.E2B_SANDBOX_TIMEOUT_MS;
  const originalAutoPause = process.env.E2B_AUTO_PAUSE;

  afterEach(() => {
    if (originalTimeout === undefined) {
      delete process.env.E2B_SANDBOX_TIMEOUT_MS;
    } else {
      process.env.E2B_SANDBOX_TIMEOUT_MS = originalTimeout;
    }
    if (originalAutoPause === undefined) {
      delete process.env.E2B_AUTO_PAUSE;
    } else {
      process.env.E2B_AUTO_PAUSE = originalAutoPause;
    }
  });

  test("resolveSandboxTimeoutMs defaults to 30 minutes and clamps to 5..60 minutes", () => {
    delete process.env.E2B_SANDBOX_TIMEOUT_MS;
    expect(resolveSandboxTimeoutMs()).toBe(30 * 60 * 1000);

    process.env.E2B_SANDBOX_TIMEOUT_MS = "invalid";
    expect(resolveSandboxTimeoutMs()).toBe(30 * 60 * 1000);

    process.env.E2B_SANDBOX_TIMEOUT_MS = "60000"; // 1 min -> clamped to 5 min
    expect(resolveSandboxTimeoutMs()).toBe(5 * 60 * 1000);

    process.env.E2B_SANDBOX_TIMEOUT_MS = String(20 * 60 * 1000);
    expect(resolveSandboxTimeoutMs()).toBe(20 * 60 * 1000);

    process.env.E2B_SANDBOX_TIMEOUT_MS = String(120 * 60 * 1000); // 120 min -> clamped to 60 min
    expect(resolveSandboxTimeoutMs()).toBe(60 * 60 * 1000);
  });

  test("resolveSandboxAutoPauseEnabled defaults to true unless explicitly false or 0", () => {
    delete process.env.E2B_AUTO_PAUSE;
    expect(resolveSandboxAutoPauseEnabled()).toBe(true);

    process.env.E2B_AUTO_PAUSE = "true";
    expect(resolveSandboxAutoPauseEnabled()).toBe(true);

    process.env.E2B_AUTO_PAUSE = "1";
    expect(resolveSandboxAutoPauseEnabled()).toBe(true);

    process.env.E2B_AUTO_PAUSE = "false";
    expect(resolveSandboxAutoPauseEnabled()).toBe(false);

    process.env.E2B_AUTO_PAUSE = " FALSE ";
    expect(resolveSandboxAutoPauseEnabled()).toBe(false);

    process.env.E2B_AUTO_PAUSE = "0";
    expect(resolveSandboxAutoPauseEnabled()).toBe(false);
  });
});
