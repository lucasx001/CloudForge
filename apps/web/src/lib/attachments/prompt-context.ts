import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { getR2ObjectBytes, isR2Configured } from "@/lib/attachments/r2-client";
import {
  type AttachmentCategory,
  INLINE_EXTRACTED_TEXT_LIMIT,
  INLINE_PREVIEW_HEAD_CHARS,
  type SerializedMessageAttachment,
  VIRTUAL_ATTACHMENTS_PREFIX,
  formatByteSize,
} from "@/lib/attachments/types";
import {
  type AgentAttachmentRow,
  getReadyAttachmentsByIdsForThread,
  listReadyThreadAttachments,
} from "@cloudforge/db";
import type {
  SandboxAttachmentWriteItem,
  SandboxSession,
} from "@cloudforge/sandbox/types";

const MAX_MULTIMODAL_IMAGES_IN_CONTEXT = 4;
const IMAGE_DATA_URL_CACHE_MAX = 24;

interface CachedImageDataUrl {
  dataUrl: string;
  cachedAt: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __cloudforgeImageDataUrlCache: Map<string, CachedImageDataUrl> | undefined;
}

function getImageDataUrlCache(): Map<string, CachedImageDataUrl> {
  if (!globalThis.__cloudforgeImageDataUrlCache) {
    globalThis.__cloudforgeImageDataUrlCache = new Map();
  }
  return globalThis.__cloudforgeImageDataUrlCache;
}

async function loadImageAttachmentAsDataUrl(
  row: AgentAttachmentRow
): Promise<string | null> {
  if (!isR2Configured()) return null;
  const cache = getImageDataUrlCache();
  const hit = cache.get(row.id);
  if (hit) {
    hit.cachedAt = Date.now();
    return hit.dataUrl;
  }

  try {
    const bytes = await getR2ObjectBytes(row.r2_key);
    const base64 = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength
    ).toString("base64");
    const dataUrl = `data:${row.mime_type || "image/png"};base64,${base64}`;

    if (cache.size >= IMAGE_DATA_URL_CACHE_MAX) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of cache.entries()) {
        if (v.cachedAt < oldestTime) {
          oldestTime = v.cachedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) cache.delete(oldestKey);
    }

    cache.set(row.id, { dataUrl, cachedAt: Date.now() });
    return dataUrl;
  } catch (err) {
    console.warn(
      `[attachments] Failed to fetch image attachment ${row.id} from R2:`,
      err
    );
    return null;
  }
}

function toSerializedMessageAttachment(
  row: AgentAttachmentRow
): SerializedMessageAttachment {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    category: row.category as AttachmentCategory,
    sandboxPath: `${VIRTUAL_ATTACHMENTS_PREFIX}/${row.sandbox_rel_path}`,
    ...(row.meta_label ? { metaLabel: row.meta_label } : {}),
    ...(row.warning_text ? { warning: row.warning_text } : {}),
  };
}

export interface TurnAttachmentPromptBundle {
  serializedAttachments: SerializedMessageAttachment[];
  internalContextText: string;
  imageAttachmentIds: string[];
}

/**
 * 构建当轮用户上传附件的模型上下文：
 * - 用户的可见 HumanMessage 只保留干净的用户输入与轻量 `cloudforge_attachments` 元数据（刷新页面绝不泄漏大段 XML）
 * - 解析出的文档文本/沙箱路径指引通过 `cloudforge_internal: true` 的紧邻消息提供给模型
 * - 图片 Base64 不存入 LangGraph Checkpoint，仅记录 `imageAttachmentIds` 并在调用 LLM 时按需从内存缓存/R2 动态挂载
 */
export async function buildTurnAttachmentPromptBundle(params: {
  threadId: string;
  attachmentIds: string[];
}): Promise<TurnAttachmentPromptBundle | null> {
  const rows = await getReadyAttachmentsByIdsForThread({
    threadId: params.threadId,
    attachmentIds: params.attachmentIds,
  });
  if (rows.length === 0) return null;

  const serializedAttachments = rows.map(toSerializedMessageAttachment);
  const imageAttachmentIds: string[] = [];
  const blocks: string[] = [
    "[用户本轮上传的本地附件上下文]",
    `以下附件已同步保存在沙箱只读隔离目录 \`${VIRTUAL_ATTACHMENTS_PREFIX}/\`（实际位于仓库外 \`/home/user/.cloudforge/attachments/\`，不会污染仓库 Git 状态与 PR Diff）：`,
  ];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const virtualPath = `${VIRTUAL_ATTACHMENTS_PREFIX}/${row.sandbox_rel_path}`;
    const extractedVirtualPath = `${virtualPath}.extracted.txt`;
    const metaDesc = [
      `类型: ${row.category}`,
      `MIME: ${row.mime_type}`,
      `大小: ${formatByteSize(row.byte_size)}`,
      ...(row.meta_label ? [row.meta_label] : []),
    ].join(" | ");

    if (row.category === "image") {
      imageAttachmentIds.push(row.id);
      blocks.push(
        [
          `<user_attachment index="${i + 1}" name="${row.filename}" sandbox_path="${virtualPath}" meta="${metaDesc}">`,
          `该附件为图像文件，已作为多模态视觉图像附加在本条消息中供你直接查看分析；原始图像文件亦位于沙箱 \`${virtualPath}\`（仅当用户明确要求将图片加入项目资源时，再通过命令复制到仓库对应目录）。`,
          `</user_attachment>`,
        ].join("\n")
      );
      continue;
    }

    const extracted = (row.extracted_text ?? "").trim();
    const warningLine = row.warning_text
      ? `\n注意：${row.warning_text}\n`
      : "";

    if (extracted.length <= INLINE_EXTRACTED_TEXT_LIMIT) {
      blocks.push(
        [
          `<user_attachment index="${i + 1}" name="${row.filename}" sandbox_path="${virtualPath}" meta="${metaDesc}">`,
          warningLine.trim(),
          extracted || "（无文本内容）",
          `</user_attachment>`,
        ]
          .filter(Boolean)
          .join("\n")
      );
    } else {
      const headPreview = extracted.slice(0, INLINE_PREVIEW_HEAD_CHARS);
      const totalLines = extracted.split("\n").length;
      blocks.push(
        [
          `<user_attachment index="${i + 1}" name="${row.filename}" sandbox_path="${virtualPath}" extracted_text_path="${extractedVirtualPath}" meta="${metaDesc}" truncated="true">`,
          warningLine.trim(),
          `[全文较长（共 ${extracted.length} 字符 / 约 ${totalLines} 行），以下展示前 ${INLINE_PREVIEW_HEAD_CHARS} 字符预览。如需查看后续章节或精确检索细节，请调用 \`read_file\` 或 \`search_code\` 访问 \`${extractedVirtualPath}\`（或原文件 \`${virtualPath}\`）]`,
          "",
          headPreview,
          "\n... [后续内容请通过沙箱只读工具按需读取] ...",
          `</user_attachment>`,
        ]
          .filter(Boolean)
          .join("\n")
      );
    }
  }

  return {
    serializedAttachments,
    internalContextText: blocks.join("\n\n"),
    imageAttachmentIds,
  };
}

/**
 * 将当前会话所有已就绪附件增量物化到 E2B 沙箱的 `/home/user/.cloudforge/attachments/`：
 * - 已存在于存活沙箱中的附件自动跳过下载，零冗余开销；
 * - 沙箱因 30 分钟空闲被释放重建后，自动从 Cloudflare R2 完整恢复所有会话附件。
 */
export async function syncThreadAttachmentsToSandbox(params: {
  threadId: string;
  session: SandboxSession;
}): Promise<void> {
  if (!isR2Configured()) return;
  const rows = await listReadyThreadAttachments(params.threadId);
  if (rows.length === 0) return;

  let existingNames = new Set<string>();
  try {
    existingNames = await params.session.listExistingAttachmentFiles();
  } catch {
    // 目录尚不存在时视作空集
  }

  const missingRows = rows.filter(
    (row) => !existingNames.has(row.sandbox_rel_path)
  );
  if (missingRows.length === 0) return;

  const downloaded = await Promise.all(
    missingRows.map(async (row): Promise<SandboxAttachmentWriteItem | null> => {
      try {
        const bytes = await getR2ObjectBytes(row.r2_key);
        return {
          sandboxRelPath: row.sandbox_rel_path,
          bytes,
          extractedText: row.extracted_text,
        };
      } catch (err) {
        console.warn(
          `[attachments] Failed to materialize attachment ${row.id} into sandbox:`,
          err
        );
        return null;
      }
    })
  );

  const validItems = downloaded.filter(
    (item): item is SandboxAttachmentWriteItem => item !== null
  );
  if (validItems.length > 0) {
    await params.session.syncAttachments(validItems);
  }
}

/**
 * 在调用底层多模态 LLM 前，为携带 `cloudforge_image_attachment_ids` 的内部附件消息动态挂载 `image_url` 内容块：
 * - 仅挂载最近 MAX_MULTIMODAL_IMAGES_IN_CONTEXT 张图像，控制视觉 Token 成本；
 * - 不修改 Checkpointer 中的持久化消息对象，保持数据库轻量洁净。
 */
export async function enrichMessagesWithAttachmentImages(params: {
  threadId: string;
  messages: BaseMessage[];
}): Promise<BaseMessage[]> {
  if (!isR2Configured() || params.messages.length === 0) {
    return params.messages;
  }

  // 从后向前收集最近的图像附件 ID（最多保留最近 4 张）
  const selectedIds = new Set<string>();
  for (let i = params.messages.length - 1; i >= 0; i -= 1) {
    const msg = params.messages[i];
    if (!HumanMessage.isInstance(msg)) continue;
    const rawIds = msg.additional_kwargs?.cloudforge_image_attachment_ids;
    if (!Array.isArray(rawIds)) continue;
    for (const id of rawIds) {
      if (
        typeof id === "string" &&
        id.trim() &&
        selectedIds.size < MAX_MULTIMODAL_IMAGES_IN_CONTEXT
      ) {
        selectedIds.add(id.trim());
      }
    }
    if (selectedIds.size >= MAX_MULTIMODAL_IMAGES_IN_CONTEXT) {
      break;
    }
  }

  if (selectedIds.size === 0) {
    return params.messages;
  }

  const rows = await getReadyAttachmentsByIdsForThread({
    threadId: params.threadId,
    attachmentIds: Array.from(selectedIds),
  });
  if (rows.length === 0) {
    return params.messages;
  }

  const dataUrlEntries = await Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      dataUrl: await loadImageAttachmentAsDataUrl(row),
    }))
  );
  const dataUrlMap = new Map<string, string>();
  for (const entry of dataUrlEntries) {
    if (entry.dataUrl) {
      dataUrlMap.set(entry.id, entry.dataUrl);
    }
  }

  if (dataUrlMap.size === 0) {
    return params.messages;
  }

  return params.messages.map((msg) => {
    if (!HumanMessage.isInstance(msg)) return msg;
    const rawIds = msg.additional_kwargs?.cloudforge_image_attachment_ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) return msg;

    const imageBlocks: Array<{
      type: "image_url";
      image_url: { url: string };
    }> = [];
    for (const id of rawIds) {
      if (typeof id !== "string") continue;
      const url = dataUrlMap.get(id.trim());
      if (url) {
        imageBlocks.push({
          type: "image_url",
          image_url: { url },
        });
      }
    }

    if (imageBlocks.length === 0) return msg;

    const existingContent = msg.content;
    const baseBlocks = Array.isArray(existingContent)
      ? [...existingContent]
      : [
          {
            type: "text" as const,
            text: typeof existingContent === "string" ? existingContent : "",
          },
        ];

    return new HumanMessage({
      content: [...baseBlocks, ...imageBlocks],
      additional_kwargs: msg.additional_kwargs,
      response_metadata: msg.response_metadata,
      id: msg.id,
    });
  });
}
