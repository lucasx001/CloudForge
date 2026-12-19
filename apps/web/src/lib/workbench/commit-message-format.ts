import type { ChangedFileEntry } from "@cloudforge/sandbox/types";

const ANGULAR_HEADER_REGEX =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\(([a-z0-9._/-]+)\))?(!)?:\s*(.+)$/i;

const MAX_COMMIT_HEADER_LENGTH = 72;

/**
 * 清洗并校验提交信息是否严格符合 Angular Conventional Commits 头部格式：
 * `<type>(<scope>): <subject>` 或 `<type>: <subject>`。
 */
export function normalizeAngularCommitMessage(raw: string): string | null {
  if (!raw) return null;

  const cleanedLines = raw
    .replace(/```[a-z]*\r?\n?/gi, "")
    .replace(/```/g, "")
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^[-*]\s+/, "")
        .replace(/^(?:commit\s*message|pr\s*title|title)\s*[:：]\s*/i, "")
        .replace(/^["'`]+|["'`]+$/g, "")
        .trim()
    )
    .filter(Boolean);

  for (const line of cleanedLines) {
    const match = line.match(ANGULAR_HEADER_REGEX);
    if (!match) continue;

    const type = match[1].toLowerCase();
    const scope = match[2]?.toLowerCase().replace(/^\/+|\/+$/g, "") || "";
    const breaking = match[3] ? "!" : "";
    let subject = match[4].trim().replace(/[.。!！;；]+$/, "").trim();
    if (!subject || subject.length < 2) continue;

    // 若 subject 以英文大写单词开头且非专有名词全大写（如 PR/API/UI/R2/E2B），按 Angular 规范转为小写开头
    if (/^[A-Z][a-z]/.test(subject)) {
      subject = subject[0].toLowerCase() + subject.slice(1);
    }

    const prefix = scope
      ? `${type}(${scope})${breaking}: `
      : `${type}${breaking}: `;
    const maxSubjectLen = Math.max(12, MAX_COMMIT_HEADER_LENGTH - prefix.length);
    if (subject.length > maxSubjectLen) {
      subject = subject.slice(0, maxSubjectLen).trimEnd();
    }
    return `${prefix}${subject}`;
  }

  return null;
}

function inferScopeFromFiles(changedFiles: ChangedFileEntry[]): string {
  const paths = changedFiles
    .map((f) => f.path.trim().replace(/^\.\//, ""))
    .filter(Boolean);
  if (paths.length === 0) return "";

  const candidates = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/").filter(Boolean);
    if (parts.length === 1) {
      if (parts[0] === "package.json" || parts[0].endsWith(".lock")) {
        candidates.add("deps");
      } else if (/\.md$/i.test(parts[0])) {
        candidates.add("docs");
      } else {
        candidates.add("root");
      }
      continue;
    }

    if (parts[0] === "src" && parts.length >= 3) {
      if (parts[1] === "app" && parts[2] === "api") {
        candidates.add("api");
      } else if (parts[1] === "components" && parts[2] !== "ui") {
        candidates.add(parts[2]);
      } else {
        candidates.add(parts[2] || parts[1]);
      }
    } else if (parts[0] === ".github") {
      candidates.add("ci");
    } else {
      candidates.add(parts[0]);
    }
  }

  if (candidates.size === 1) {
    const [only] = Array.from(candidates);
    const safe = only.toLowerCase().replace(/[^a-z0-9._-]/g, "");
    if (safe && safe !== "root") {
      return safe.slice(0, 20);
    }
  }
  return "";
}

function inferTypeFromContext(params: {
  changedFiles: ChangedFileEntry[];
  summary?: string;
  turnInput?: string;
}): string {
  const { changedFiles, summary = "", turnInput = "" } = params;
  const paths = changedFiles.map((f) => f.path.toLowerCase());

  if (paths.length > 0 && paths.every((p) => p.endsWith(".md"))) {
    return "docs";
  }
  if (
    paths.length > 0 &&
    paths.every(
      (p) =>
        p.includes(".test.") ||
        p.includes(".spec.") ||
        p.startsWith("tests/") ||
        p.startsWith("__tests__/")
    )
  ) {
    return "test";
  }
  if (paths.length > 0 && paths.every((p) => p.startsWith(".github/"))) {
    return "ci";
  }

  const combined = `${turnInput}\n${summary}`.toLowerCase();
  if (/(fix|bug|修复|报错|异常|崩溃|解决.*问题)/i.test(combined)) {
    return "fix";
  }
  if (/(perf|性能|加速|缓存)/i.test(combined)) {
    return "perf";
  }
  if (/(refactor|重构|清理|冗余|优化)/i.test(combined)) {
    return "refactor";
  }
  if (/(style|样式|字号|字体|排版|css)/i.test(combined)) {
    return "style";
  }
  if (/(doc|readme|文档|注释)/i.test(combined)) {
    return "docs";
  }
  if (/(test|单测|测试)/i.test(combined)) {
    return "test";
  }
  if (/(feat|新增|添加|支持|实现|功能)/i.test(combined)) {
    return "feat";
  }

  return "chore";
}

/**
 * 客户端/服务端通用的确定性 Angular Conventional Commits 兜底生成（绝不输出 `[CloudForge] /plan ...`）。
 */
export function buildFallbackAngularCommitMessage(params: {
  changedFiles?: ChangedFileEntry[];
  summary?: string;
  turnInput?: string;
  existingPrNumber?: number;
}): string {
  const changedFiles = params.changedFiles ?? [];
  const type = inferTypeFromContext({
    changedFiles,
    summary: params.summary,
    turnInput: params.turnInput,
  });
  const scope = inferScopeFromFiles(changedFiles);

  const cleanedInput = (params.turnInput || "")
    .trim()
    .replace(/^\/[a-z]+\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/[.。!！]+$/, "")
    .trim();

  const subjectBase = cleanedInput
    ? cleanedInput
    : params.existingPrNumber
      ? `update changes for PR #${params.existingPrNumber}`
      : changedFiles.length > 0
        ? `update ${changedFiles.length} file${changedFiles.length > 1 ? "s" : ""}`
        : "update workspace changes";

  const candidate = scope
    ? `${type}(${scope}): ${subjectBase}`
    : `${type}: ${subjectBase}`;

  return (
    normalizeAngularCommitMessage(candidate) ??
    `chore: update ${Math.max(1, changedFiles.length)} file${changedFiles.length > 1 ? "s" : ""}`
  );
}
