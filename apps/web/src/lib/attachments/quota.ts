import { and, eq, inArray, sql } from "drizzle-orm";
import { parseAttachmentBytes } from "@/lib/attachments/parser";
import {
  assertR2Configured,
  createR2PresignedPutUrl,
  deleteR2Objects,
  getR2ObjectBytes,
  headR2Object,
  isR2Configured,
  resolveR2QuotaLimits,
  scanR2BucketInventory,
} from "@/lib/attachments/r2-client";
import {
  type AttachmentCategory,
  MAX_SINGLE_ATTACHMENT_BYTES,
  PER_OBJECT_OVERHEAD_BYTES,
  type R2QuotaUsageSnapshot,
  type UploadedAttachmentSummary,
  VIRTUAL_ATTACHMENTS_PREFIX,
  buildAttachmentPreviewUrl,
  formatR2DecimalCapacity,
  sanitizeAttachmentFilename,
} from "@/lib/attachments/types";
import {
  type AgentAttachmentRow,
  agentAttachments,
  getAgentAttachmentById,
  getBucketTrackedUsageStats,
  isDatabaseConfigured,
  listAllThreadAttachments,
  listStaleUploadingAttachments,
  r2BucketQuotas,
} from "@cloudforge/db";
import { getDrizzleDb } from "@cloudforge/db/drizzle";

const STALE_UPLOADING_TTL_MS = 10 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
const HIGH_WATERMARK_RECONCILE_RATIO = 0.85;

export class R2QuotaExceededError extends Error {
  readonly code = "R2_QUOTA_EXCEEDED" as const;
  readonly status = 507;
  readonly usage: R2QuotaUsageSnapshot;
  readonly incomingBytes: number;

  constructor(usage: R2QuotaUsageSnapshot, incomingBytes: number) {
    const message = `附件存储空间已达到 Cloudflare R2 容量阈值（当前已占用 ${formatR2DecimalCapacity(
      usage.totalOccupiedBytes
    )}，本次文件 ${formatR2DecimalCapacity(
      incomingBytes
    )}，已触达 ${usage.thresholdPercent}% 安全上限 ${formatR2DecimalCapacity(
      usage.thresholdBytes
    )} / 总预算 ${formatR2DecimalCapacity(
      usage.maxBytes
    )}），禁止继续上传。请先删除无用的历史会话或清理 R2 存储桶空间。`;
    super(message);
    this.name = "R2QuotaExceededError";
    this.usage = usage;
    this.incomingBytes = incomingBytes;
  }
}

function serializeAttachmentSummary(
  row: AgentAttachmentRow
): UploadedAttachmentSummary {
  return {
    id: row.id,
    threadId: row.thread_id,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    category: row.category as AttachmentCategory,
    sandboxPath: `${VIRTUAL_ATTACHMENTS_PREFIX}/${row.sandbox_rel_path}`,
    ...(row.meta_label ? { metaLabel: row.meta_label } : {}),
    ...(row.warning_text ? { warning: row.warning_text } : {}),
    previewUrl: buildAttachmentPreviewUrl(row.id),
  };
}

function assertAttachmentInfraReady() {
  if (!isDatabaseConfigured()) {
    throw new Error(
      "附件上传需要启用 PostgreSQL 数据库以精确核算 R2 10GB 容量上限，请先配置 DATABASE_URL。"
    );
  }
  return assertR2Configured();
}

/**
 * 清理超过 10 分钟未完成上传（例如用户关闭标签页或断网）的预占记录：
 * 先幂等删除 R2 中可能已上传的对象，再释放 reserved_bytes。
 */
async function sweepStaleUploadingAttachments(): Promise<void> {
  if (!isDatabaseConfigured() || !isR2Configured()) return;
  const cutoff = Date.now() - STALE_UPLOADING_TTL_MS;
  const staleRows = await listStaleUploadingAttachments(cutoff, 50);
  if (staleRows.length === 0) return;

  const keys = staleRows.map((r) => r.r2_key);
  const confirmedDeleted = await deleteR2Objects(keys);
  const releasableRows = staleRows.filter((r) => confirmedDeleted.has(r.r2_key));
  if (releasableRows.length === 0) return;

  const db = getDrizzleDb();
  const byBucket = new Map<string, AgentAttachmentRow[]>();
  for (const row of releasableRows) {
    const list = byBucket.get(row.r2_bucket) ?? [];
    list.push(row);
    byBucket.set(row.r2_bucket, list);
  }

  for (const [bucketName, rows] of byBucket.entries()) {
    const ids = rows.map((r) => r.id);
    const releaseReserved = rows.reduce((sum, r) => sum + r.byte_size, 0);

    await db.transaction(async (tx) => {
      await tx.delete(agentAttachments).where(inArray(agentAttachments.id, ids));
      await tx
        .update(r2BucketQuotas)
        .set({
          reserved_bytes: sql`GREATEST(0, ${r2BucketQuotas.reserved_bytes} - ${releaseReserved})`,
          updated_at: Date.now(),
        })
        .where(eq(r2BucketQuotas.bucket_name, bucketName));
    });
  }
}

/**
 * 与 Cloudflare R2 存储桶真实对象列表进行对账：
 * - 统计所有不在 `agent_attachments` 表中的桶内外部文件体积（`external_used_bytes`）
 * - 用数据库权威 `ready` / `uploading` 统计校准 `tracked_used_bytes` 与 `reserved_bytes`
 * 确保存储桶内不论何种来源的对象总和永远不会突破 10GB 预算阈值。
 */
async function reconcileQuotaWithR2Bucket(
  bucketName: string
): Promise<R2QuotaUsageSnapshot> {
  const limits = resolveR2QuotaLimits();
  const [inventory, dbStats] = await Promise.all([
    scanR2BucketInventory(),
    getBucketTrackedUsageStats(bucketName),
  ]);

  let externalUsedBytes = 0;
  for (const obj of inventory.objects) {
    if (!dbStats.knownKeys.has(obj.key)) {
      externalUsedBytes += obj.size;
    }
  }

  const now = Date.now();
  const db = getDrizzleDb();
  await db
    .insert(r2BucketQuotas)
    .values({
      bucket_name: bucketName,
      tracked_used_bytes: dbStats.trackedUsedBytes,
      external_used_bytes: externalUsedBytes,
      reserved_bytes: dbStats.reservedBytes,
      object_count: inventory.objectCount,
      last_reconciled_at: now,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: r2BucketQuotas.bucket_name,
      set: {
        tracked_used_bytes: dbStats.trackedUsedBytes,
        external_used_bytes: externalUsedBytes,
        reserved_bytes: dbStats.reservedBytes,
        object_count: inventory.objectCount,
        last_reconciled_at: now,
        updated_at: now,
      },
    });

  const totalOccupiedBytes =
    dbStats.trackedUsedBytes + externalUsedBytes + dbStats.reservedBytes;

  return {
    bucketName,
    trackedUsedBytes: dbStats.trackedUsedBytes,
    externalUsedBytes,
    reservedBytes: dbStats.reservedBytes,
    totalOccupiedBytes,
    thresholdBytes: limits.thresholdBytes,
    maxBytes: limits.maxBytes,
    thresholdPercent: limits.thresholdPercent,
  };
}

/**
 * 事务级原子预占 R2 存储配额并签发预签名直传 URL：
 * 若当前已用容量 + 预占容量 + 本次上传大小超过 10GB 的 95% 阈值，立即抛出 `R2QuotaExceededError`（不签发任何上传凭证）。
 */
export async function reserveAttachmentQuotaAndPresign(params: {
  threadId: string;
  userId: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  category: AttachmentCategory;
}): Promise<{
  attachmentId: string;
  uploadUrl: string;
  r2Key: string;
  usage: R2QuotaUsageSnapshot;
}> {
  const r2Config = assertAttachmentInfraReady();
  const limits = resolveR2QuotaLimits();
  const bucketName = r2Config.bucketName;

  await sweepStaleUploadingAttachments().catch(() => {});

  const db = getDrizzleDb();
  const existingQuotaRows = await db
    .select()
    .from(r2BucketQuotas)
    .where(eq(r2BucketQuotas.bucket_name, bucketName))
    .limit(1);

  const existingQuota = existingQuotaRows[0];
  const now = Date.now();
  const estimatedOccupied = existingQuota
    ? existingQuota.tracked_used_bytes +
      existingQuota.external_used_bytes +
      existingQuota.reserved_bytes
    : 0;
  const needsReconcile =
    !existingQuota ||
    existingQuota.last_reconciled_at === 0 ||
    now - existingQuota.last_reconciled_at > RECONCILE_INTERVAL_MS ||
    estimatedOccupied + params.byteSize >=
      limits.thresholdBytes * HIGH_WATERMARK_RECONCILE_RATIO;

  if (needsReconcile) {
    await reconcileQuotaWithR2Bucket(bucketName);
  }

  const attachmentId = `att_${crypto.randomUUID().replace(/-/g, "")}`;
  const safeName = sanitizeAttachmentFilename(params.filename);
  const shortPrefix = attachmentId.slice(4, 12);
  const sandboxRelPath = `${shortPrefix}_${safeName}`;
  const r2Key = `threads/${params.threadId}/${attachmentId}/${safeName}`;

  const usageAfterReserve = await db.transaction(async (tx) => {
    const txNow = Date.now();
    await tx
      .insert(r2BucketQuotas)
      .values({
        bucket_name: bucketName,
        tracked_used_bytes: 0,
        external_used_bytes: 0,
        reserved_bytes: 0,
        object_count: 0,
        last_reconciled_at: 0,
        updated_at: txNow,
      })
      .onConflictDoNothing();

    const [locked] = await tx
      .select()
      .from(r2BucketQuotas)
      .where(eq(r2BucketQuotas.bucket_name, bucketName))
      .for("update");

    const totalOccupiedBytes =
      locked.tracked_used_bytes +
      locked.external_used_bytes +
      locked.reserved_bytes;

    const currentSnapshot: R2QuotaUsageSnapshot = {
      bucketName,
      trackedUsedBytes: locked.tracked_used_bytes,
      externalUsedBytes: locked.external_used_bytes,
      reservedBytes: locked.reserved_bytes,
      totalOccupiedBytes,
      thresholdBytes: limits.thresholdBytes,
      maxBytes: limits.maxBytes,
      thresholdPercent: limits.thresholdPercent,
    };

    const projectedBytes =
      totalOccupiedBytes + params.byteSize + PER_OBJECT_OVERHEAD_BYTES;

    if (projectedBytes > limits.thresholdBytes) {
      throw new R2QuotaExceededError(currentSnapshot, params.byteSize);
    }

    const nextReserved = locked.reserved_bytes + params.byteSize;
    await tx
      .update(r2BucketQuotas)
      .set({
        reserved_bytes: nextReserved,
        updated_at: txNow,
      })
      .where(eq(r2BucketQuotas.bucket_name, bucketName));

    await tx.insert(agentAttachments).values({
      id: attachmentId,
      thread_id: params.threadId,
      user_id: params.userId,
      r2_bucket: bucketName,
      r2_key: r2Key,
      filename: params.filename.trim().slice(0, 200),
      mime_type: params.mimeType,
      byte_size: params.byteSize,
      category: params.category,
      status: "uploading",
      sandbox_rel_path: sandboxRelPath,
      extracted_text: null,
      meta_label: null,
      warning_text: null,
      created_at: txNow,
      updated_at: txNow,
    });

    return {
      ...currentSnapshot,
      reservedBytes: nextReserved,
      totalOccupiedBytes:
        locked.tracked_used_bytes + locked.external_used_bytes + nextReserved,
    };
  });

  try {
    const { uploadUrl } = await createR2PresignedPutUrl({
      key: r2Key,
      contentType: params.mimeType,
      contentLength: params.byteSize,
      expiresInSeconds: 300,
    });

    return {
      attachmentId,
      uploadUrl,
      r2Key,
      usage: usageAfterReserve,
    };
  } catch (err) {
    // 预签名生成异常时回滚数据库预占额度
    await db.transaction(async (tx) => {
      await tx
        .delete(agentAttachments)
        .where(eq(agentAttachments.id, attachmentId));
      await tx
        .update(r2BucketQuotas)
        .set({
          reserved_bytes: sql`GREATEST(0, ${r2BucketQuotas.reserved_bytes} - ${params.byteSize})`,
          updated_at: Date.now(),
        })
        .where(eq(r2BucketQuotas.bucket_name, bucketName));
    });
    throw err;
  }
}

async function rollbackFailedDraftAttachment(
  row: AgentAttachmentRow,
  deleteFromR2: boolean
): Promise<void> {
  if (deleteFromR2) {
    await deleteR2Objects([row.r2_key]).catch(() => {});
  }
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx.delete(agentAttachments).where(eq(agentAttachments.id, row.id));
    if (row.status === "uploading") {
      await tx
        .update(r2BucketQuotas)
        .set({
          reserved_bytes: sql`GREATEST(0, ${r2BucketQuotas.reserved_bytes} - ${row.byte_size})`,
          updated_at: Date.now(),
        })
        .where(eq(r2BucketQuotas.bucket_name, row.r2_bucket));
    }
  });
}

/**
 * 浏览器直传 R2 完成后：
 * 1. HeadObject 复核实际文件大小（拦截任何篡改体积或超额行为）；
 * 2. 拉取文件内容执行服务端多格式解析（PDF / Word / Excel / 文本 / 图像校验）；
 * 3. 在行锁事务中将预占容量转为正式已用容量并标记 `status = "ready"`。
 */
export async function finalizeAttachmentUpload(params: {
  attachmentId: string;
  userId: string;
}): Promise<UploadedAttachmentSummary> {
  assertAttachmentInfraReady();
  const row = await getAgentAttachmentById(params.attachmentId);
  if (!row) {
    throw new Error("未找到对应的附件上传记录，可能已过期或已被移除");
  }
  if (row.user_id !== params.userId) {
    throw new Error("无权操作该附件");
  }
  if (row.status === "ready") {
    return serializeAttachmentSummary(row);
  }

  const head = await headR2Object(row.r2_key);
  if (!head.exists || head.contentLength <= 0) {
    await rollbackFailedDraftAttachment(row, false);
    throw new Error("文件尚未成功上传至 Cloudflare R2，请重试");
  }

  const actualBytes = head.contentLength;
  const maxAllowedDeclaredDrift = row.byte_size + 4096;
  if (
    actualBytes > MAX_SINGLE_ATTACHMENT_BYTES ||
    actualBytes > maxAllowedDeclaredDrift
  ) {
    await rollbackFailedDraftAttachment(row, true);
    throw new Error(
      `上传文件实际体积异常（${actualBytes} B），已自动从 Cloudflare R2 清理并拒绝入库`
    );
  }

  let parsedResult: Awaited<ReturnType<typeof parseAttachmentBytes>>;
  try {
    const objectBytes = await getR2ObjectBytes(row.r2_key);
    parsedResult = await parseAttachmentBytes({
      bytes: objectBytes,
      filename: row.filename,
      mimeType: row.mime_type,
      category: row.category as AttachmentCategory,
    });
  } catch (err) {
    await rollbackFailedDraftAttachment(row, true);
    throw err;
  }

  const limits = resolveR2QuotaLimits();
  const db = getDrizzleDb();

  let finalizedRow: AgentAttachmentRow;
  try {
    finalizedRow = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(r2BucketQuotas)
        .where(eq(r2BucketQuotas.bucket_name, row.r2_bucket))
        .for("update");

      const nextReserved = Math.max(0, locked.reserved_bytes - row.byte_size);
      const projectedTotal =
        locked.tracked_used_bytes +
        locked.external_used_bytes +
        nextReserved +
        actualBytes +
        PER_OBJECT_OVERHEAD_BYTES;

      if (projectedTotal > limits.thresholdBytes) {
        const snapshot: R2QuotaUsageSnapshot = {
          bucketName: row.r2_bucket,
          trackedUsedBytes: locked.tracked_used_bytes,
          externalUsedBytes: locked.external_used_bytes,
          reservedBytes: nextReserved,
          totalOccupiedBytes:
            locked.tracked_used_bytes +
            locked.external_used_bytes +
            nextReserved,
          thresholdBytes: limits.thresholdBytes,
          maxBytes: limits.maxBytes,
          thresholdPercent: limits.thresholdPercent,
        };
        throw new R2QuotaExceededError(snapshot, actualBytes);
      }

      const now = Date.now();
      await tx
        .update(r2BucketQuotas)
        .set({
          reserved_bytes: nextReserved,
          tracked_used_bytes: locked.tracked_used_bytes + actualBytes,
          object_count: locked.object_count + 1,
          updated_at: now,
        })
        .where(eq(r2BucketQuotas.bucket_name, row.r2_bucket));

      const [updated] = await tx
        .update(agentAttachments)
        .set({
          byte_size: actualBytes,
          status: "ready",
          extracted_text: parsedResult.extractedText,
          meta_label: parsedResult.metaLabel ?? null,
          warning_text: parsedResult.warning ?? null,
          updated_at: now,
        })
        .where(
          and(
            eq(agentAttachments.id, row.id),
            eq(agentAttachments.user_id, params.userId)
          )
        )
        .returning();

      return updated;
    });
  } catch (err) {
    await rollbackFailedDraftAttachment(row, true);
    throw err;
  }

  return serializeAttachmentSummary(finalizedRow);
}

/**
 * 用户移除单个附件：先从 Cloudflare R2 物理删除对象，确认删除后再扣减已用配额并删除数据库记录。
 */
export async function deleteSingleAttachmentAndReleaseQuota(params: {
  attachmentId: string;
  userId: string;
}): Promise<boolean> {
  if (!isDatabaseConfigured()) return false;
  const row = await getAgentAttachmentById(params.attachmentId);
  if (!row) return true;
  if (row.user_id !== params.userId) {
    throw new Error("无权删除该附件");
  }

  const confirmed = await deleteR2Objects([row.r2_key]);
  if (!confirmed.has(row.r2_key)) {
    throw new Error("清理 Cloudflare R2 远端文件失败，请稍后重试");
  }

  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx.delete(agentAttachments).where(eq(agentAttachments.id, row.id));
    await tx
      .update(r2BucketQuotas)
      .set({
        ...(row.status === "ready"
          ? {
              tracked_used_bytes: sql`GREATEST(0, ${r2BucketQuotas.tracked_used_bytes} - ${row.byte_size})`,
              object_count: sql`GREATEST(0, ${r2BucketQuotas.object_count} - 1)`,
            }
          : {
              reserved_bytes: sql`GREATEST(0, ${r2BucketQuotas.reserved_bytes} - ${row.byte_size})`,
            }),
        updated_at: Date.now(),
      })
      .where(eq(r2BucketQuotas.bucket_name, row.r2_bucket));
  });

  return true;
}

/**
 * 删除会话时联动清理该会话在 Cloudflare R2 上的所有附件，并精确归还 10GB 配额账本。
 */
export async function deleteThreadAttachmentsFromR2(
  threadId: string
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const rows = await listAllThreadAttachments(threadId);
  if (rows.length === 0 || !isR2Configured()) return;

  const confirmedDeletedKeys = await deleteR2Objects(rows.map((r) => r.r2_key));
  const deletedRows = rows.filter((r) => confirmedDeletedKeys.has(r.r2_key));
  if (deletedRows.length === 0) return;

  const db = getDrizzleDb();
  const byBucket = new Map<string, AgentAttachmentRow[]>();
  for (const row of deletedRows) {
    const list = byBucket.get(row.r2_bucket) ?? [];
    list.push(row);
    byBucket.set(row.r2_bucket, list);
  }

  for (const [bucketName, bucketRows] of byBucket.entries()) {
    const ids = bucketRows.map((r) => r.id);
    let releaseTracked = 0;
    let releaseReserved = 0;
    let releaseObjects = 0;

    for (const r of bucketRows) {
      if (r.status === "ready") {
        releaseTracked += r.byte_size;
        releaseObjects += 1;
      } else if (r.status === "uploading") {
        releaseReserved += r.byte_size;
      }
    }

    await db.transaction(async (tx) => {
      await tx.delete(agentAttachments).where(inArray(agentAttachments.id, ids));
      await tx
        .update(r2BucketQuotas)
        .set({
          tracked_used_bytes: sql`GREATEST(0, ${r2BucketQuotas.tracked_used_bytes} - ${releaseTracked})`,
          reserved_bytes: sql`GREATEST(0, ${r2BucketQuotas.reserved_bytes} - ${releaseReserved})`,
          object_count: sql`GREATEST(0, ${r2BucketQuotas.object_count} - ${releaseObjects})`,
          updated_at: Date.now(),
        })
        .where(eq(r2BucketQuotas.bucket_name, bucketName));
    });
  }
}
