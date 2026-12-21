import { NextResponse } from "next/server";
import { z } from "zod";
import {
  R2QuotaExceededError,
  reserveAttachmentQuotaAndPresign,
} from "@/lib/attachments/quota";
import { getR2SecretsForRedaction } from "@/lib/attachments/r2-client";
import {
  MAX_SINGLE_ATTACHMENT_BYTES,
  classifyAttachmentFile,
  formatByteSize,
} from "@/lib/attachments/types";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import { getAgentTaskById } from "@cloudforge/db";
import { redactSecrets } from "@cloudforge/sandbox/types";

const presignInputSchema = z.object({
  threadId: z.string().trim().min(1, "缺少会话 ID"),
  filename: z.string().trim().min(1, "文件名不能为空").max(200, "文件名过长"),
  mimeType: z.string().optional(),
  byteSize: z.number().int().positive("文件大小必须大于 0"),
});

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { ok: false, error: "请先通过 GitHub 登录后再上传附件" },
      { status: 401 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "请求体格式无效" },
      { status: 400 }
    );
  }

  const parsed = presignInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: parsed.error.issues[0]?.message || "附件参数不合法",
      },
      { status: 400 }
    );
  }

  const { threadId, filename, mimeType, byteSize } = parsed.data;

  if (byteSize > MAX_SINGLE_ATTACHMENT_BYTES) {
    return NextResponse.json(
      {
        ok: false,
        error: `文件 "${filename}" 体积过大（${formatByteSize(byteSize)}），单个附件上限为 ${formatByteSize(MAX_SINGLE_ATTACHMENT_BYTES)}`,
      },
      { status: 413 }
    );
  }

  const classified = classifyAttachmentFile(filename, mimeType);
  if (!classified.ok) {
    return NextResponse.json(
      { ok: false, error: classified.reason },
      { status: 400 }
    );
  }

  const task = await getAgentTaskById(threadId);
  if (!task) {
    return NextResponse.json(
      { ok: false, error: "当前会话不存在或尚未初始化完成" },
      { status: 404 }
    );
  }

  // fail-closed：`agent_tasks.user_id` 可空，NULL 时绝不放行
  const access = checkAgentTaskOwnership(task, auth.user.id, {
    notFound: "当前会话不存在或尚未初始化完成",
    forbidden: "无权向该会话上传附件",
  });
  if (!access.ok) {
    return NextResponse.json(
      { ok: false, error: access.error },
      { status: access.status }
    );
  }

  if (task.status === "pr_merged") {
    return NextResponse.json(
      { ok: false, error: "当前会话关联的 PR 已合并，会话已锁定，禁止上传附件" },
      { status: 409 }
    );
  }

  try {
    const reserved = await reserveAttachmentQuotaAndPresign({
      threadId,
      userId: auth.user.id,
      filename,
      mimeType: classified.normalizedMimeType,
      byteSize,
      category: classified.category,
    });

    return NextResponse.json({
      ok: true,
      attachmentId: reserved.attachmentId,
      uploadUrl: reserved.uploadUrl,
      contentType: classified.normalizedMimeType,
      category: classified.category,
      usage: reserved.usage,
    });
  } catch (err) {
    if (err instanceof R2QuotaExceededError) {
      return NextResponse.json(
        {
          ok: false,
          code: err.code,
          error: err.message,
          usage: err.usage,
        },
        { status: err.status }
      );
    }

    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : "准备附件上传凭证失败",
      getR2SecretsForRedaction()
    );
    return NextResponse.json({ ok: false, error: safeMsg }, { status: 500 });
  }
}
