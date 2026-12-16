export type AttachmentCategory =
  | "image"
  | "document"
  | "spreadsheet"
  | "text";

/**
 * Cloudflare R2 免费额度严格采用十进制 10 GB（10 * 10^9 = 10,000,000,000 字节），
 * 而非二进制 10 GiB（10,737,418,240 字节）。
 */
export const DEFAULT_R2_MAX_STORAGE_BYTES = 10_000_000_000;

/**
 * 默认达到 R2 容量上限的 95%（即 9.50 GB / 9,500,000,000 字节）时熔断并禁止上传，
 * 预留 5% 安全余量吸收对象元数据开销，确保绝不越过 10 GB 免费计费线。
 */
export const DEFAULT_R2_THRESHOLD_PERCENT = 95;

/**
 * R2 单对象元数据估算冗余（4 KB），纳入预占计算避免海量极小文件穿透计费上限。
 */
export const PER_OBJECT_OVERHEAD_BYTES = 4_096;

/**
 * 单文件最大允许体积：20 MB（基于 R2 预签名直传，不受 Vercel 4.5MB 请求体限制）。
 */
export const MAX_SINGLE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/**
 * 单轮发送最多携带 5 个附件。
 */
export const MAX_ATTACHMENTS_PER_TURN = 5;

/**
 * 文本/文档解析结果在 HumanMessage 中直接全量内联的最大字符阈值；
 * 超过此阈值时内联前 INLINE_PREVIEW_HEAD_CHARS 字符预览，并引导 Agent 通过沙箱 `.attachments/` 按需分页精读。
 */
export const INLINE_EXTRACTED_TEXT_LIMIT = 12_000;
export const INLINE_PREVIEW_HEAD_CHARS = 6_000;

/**
 * 沙箱只读工具（read_file / search_code / list_files）访问用户上传附件的虚拟路径前缀，
 * 实际映射到仓库目录外的 `/home/user/.cloudforge/attachments`，100% 不污染 Git 工作树与 PR Diff。
 */
export const VIRTUAL_ATTACHMENTS_PREFIX = ".attachments";

export interface UploadedAttachmentSummary {
  id: string;
  threadId: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  category: AttachmentCategory;
  sandboxPath: string;
  metaLabel?: string;
  warning?: string;
  previewUrl: string;
}

export interface SerializedMessageAttachment {
  id: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  category: AttachmentCategory;
  sandboxPath: string;
  metaLabel?: string;
  warning?: string;
}

export interface R2QuotaUsageSnapshot {
  bucketName: string;
  trackedUsedBytes: number;
  externalUsedBytes: number;
  reservedBytes: number;
  totalOccupiedBytes: number;
  thresholdBytes: number;
  maxBytes: number;
  thresholdPercent: number;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

const SPREADSHEET_EXTENSIONS = new Set([".xlsx", ".xls"]);
const SPREADSHEET_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".log",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".ini",
  ".conf",
  ".cfg",
  ".properties",
  ".sql",
  ".graphql",
  ".gql",
  ".prisma",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cc",
  ".cs",
  ".php",
  ".rb",
  ".lua",
  ".r",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".bat",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".astro",
  ".svg",
  ".diff",
  ".patch",
]);

const TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".env.example",
  ".env.sample",
]);

const TEXT_EXACT_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/graphql",
  "application/x-sh",
  "image/svg+xml",
]);

export const ATTACHMENT_INPUT_ACCEPT = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  ".pdf",
  ".docx",
  ".xlsx",
  ".xls",
  ".csv",
  ".tsv",
  ".txt",
  ".md",
  ".log",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".sql",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".cs",
  ".php",
  ".rb",
  ".sh",
  ".css",
  ".scss",
  ".html",
  ".vue",
  ".svelte",
  ".svg",
  ".diff",
  ".patch",
].join(",");

export function getFileExtensionLower(filename: string): string {
  const base = filename.trim().split(/[\\/]/).pop() ?? "";
  const lowerBase = base.toLowerCase();
  const dotIdx = lowerBase.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return lowerBase.slice(dotIdx);
}

export interface ClassifiedAttachmentResult {
  ok: true;
  category: AttachmentCategory;
  normalizedMimeType: string;
}

export interface RejectedAttachmentResult {
  ok: false;
  reason: string;
}

export function classifyAttachmentFile(
  filename: string,
  rawMimeType?: string
): ClassifiedAttachmentResult | RejectedAttachmentResult {
  const trimmedName = filename.trim();
  if (!trimmedName) {
    return { ok: false, reason: "文件名不能为空" };
  }

  const baseLower = (trimmedName.split(/[\\/]/).pop() ?? "").toLowerCase();
  const ext = getFileExtensionLower(trimmedName);
  const mime = (rawMimeType ?? "").trim().toLowerCase().split(";")[0]?.trim() ?? "";

  if (ext === ".doc") {
    return {
      ok: false,
      reason: `暂不支持旧版二进制 Word 文件（${trimmedName}），请另存为 .docx 或 .pdf 后再上传`,
    };
  }

  // SVG 统一归入代码/文本类，便于代码模型直接读取 XML 结构且规避富文本渲染风险
  if (ext === ".svg" || mime === "image/svg+xml") {
    return {
      ok: true,
      category: "text",
      normalizedMimeType: "image/svg+xml",
    };
  }

  if (IMAGE_EXTENSIONS.has(ext) || IMAGE_MIME_TYPES.has(mime)) {
    const inferredMime =
      IMAGE_MIME_TYPES.has(mime)
        ? mime === "image/jpg"
          ? "image/jpeg"
          : mime
        : ext === ".png"
          ? "image/png"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/jpeg";
    return {
      ok: true,
      category: "image",
      normalizedMimeType: inferredMime,
    };
  }

  if (ext === ".pdf" || mime === "application/pdf") {
    return {
      ok: true,
      category: "document",
      normalizedMimeType: "application/pdf",
    };
  }

  if (
    ext === ".docx" ||
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return {
      ok: true,
      category: "document",
      normalizedMimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
  }

  if (SPREADSHEET_EXTENSIONS.has(ext) || SPREADSHEET_MIME_TYPES.has(mime)) {
    const inferredMime =
      ext === ".xls" || mime === "application/vnd.ms-excel"
        ? "application/vnd.ms-excel"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    return {
      ok: true,
      category: "spreadsheet",
      normalizedMimeType: inferredMime,
    };
  }

  if (
    TEXT_EXTENSIONS.has(ext) ||
    TEXT_BASENAMES.has(baseLower) ||
    mime.startsWith("text/") ||
    TEXT_EXACT_MIMES.has(mime)
  ) {
    const inferredMime =
      mime && mime !== "application/octet-stream"
        ? mime
        : ext === ".csv"
          ? "text/csv"
          : ext === ".json" || ext === ".jsonl"
            ? "application/json"
            : ext === ".md" || ext === ".markdown"
              ? "text/markdown"
              : "text/plain";
    return {
      ok: true,
      category: "text",
      normalizedMimeType: inferredMime,
    };
  }

  return {
    ok: false,
    reason: `不支持的文件格式（${trimmedName}）。支持上传图片（PNG/JPG/WebP/GIF）、PDF、Word (.docx)、Excel (.xlsx/.xls) 以及代码/文本/日志/CSV 文件。`,
  };
}

export function sanitizeAttachmentFilename(rawName: string): string {
  const base = (rawName.trim().split(/[\\/]/).pop() ?? "attachment")
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .replace(/[<>:"|?*]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "");
  const safe = base.slice(0, 120).trim();
  return safe || "attachment";
}

export function buildAttachmentPreviewUrl(attachmentId: string): string {
  return `/api/agent/attachments/${encodeURIComponent(attachmentId)}`;
}

/**
 * 常规文件大小展示（KB / MB 使用阅读习惯友好的单位）。
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * R2 存储桶配额按 Cloudflare 十进制计费单位格式化（1 GB = 1,000,000,000 B，1 MB = 1,000,000 B），
 * 确保报错文案与 Cloudflare 账单仪表盘完全一致。
 */
export function formatR2DecimalCapacity(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 100_000_000) {
    return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  }
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(2)} MB`;
  }
  if (bytes >= 1_000) {
    return `${(bytes / 1_000).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}
