import { NextResponse } from "next/server";
import {
  R2QuotaExceededError,
  deleteSingleAttachmentAndReleaseQuota,
  finalizeAttachmentUpload,
} from "@/lib/attachments/quota";
import {
  createR2PresignedGetUrl,
  getR2SecretsForRedaction,
  putR2ObjectBytes,
} from "@/lib/attachments/r2-client";
import { MAX_SINGLE_ATTACHMENT_BYTES } from "@/lib/attachments/types";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { toSafeErrorMessage } from "@/lib/server/error-response";
import { getAgentAttachmentById } from "@cloudforge/db";
import { redactSecrets } from "@cloudforge/sandbox/types";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * quota.ts 抛出的业务错误目前是裸 Error，路由层按消息收敛状态码
 * （不改 quota.ts 以免影响其它调用方）。
 */
function classifyAttachmentError(err: unknown): {
  status: number;
  error: string;
} {
  const msg = err instanceof Error ? err.message : "";
  if (/无权|没有权限|不属于当前用户/.test(msg)) {
    return { status: 403, error: msg || "无权操作该附件" };
  }
  if (/不存在|未找到/.test(msg)) {
    return { status: 404, error: msg || "附件不存在" };
  }
  if (/超过|过大|不合法|无效|缺少|不能为空|尚未/.test(msg)) {
    return { status: 400, error: msg || "附件请求不合法" };
  }
  return {
    status: 500,
    error: toSafeErrorMessage(err, "附件处理失败，请稍后重试", [
      ...getR2SecretsForRedaction(),
    ]),
  };
}

export async function GET(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先通过 GitHub 登录" }, { status: 401 });
  }

  const { id } = await context.params;
  const attachmentId = id?.trim();
  if (!attachmentId) {
    return NextResponse.json({ error: "缺少附件 ID" }, { status: 400 });
  }

  const row = await getAgentAttachmentById(attachmentId);
  if (!row || row.status !== "ready") {
    return NextResponse.json({ error: "附件不存在或尚未就绪" }, { status: 404 });
  }

  if (row.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权访问该附件" }, { status: 403 });
  }

  const url = new URL(req.url);
  const forceDownload = url.searchParams.get("download") === "1";

  try {
    const signedUrl = await createR2PresignedGetUrl({
      key: row.r2_key,
      filename: row.filename,
      contentType: row.mime_type,
      inline: !forceDownload,
      expiresInSeconds: 600,
    });

    return NextResponse.redirect(signedUrl, {
      status: 302,
      headers: {
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (err) {
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : "生成附件预览链接失败",
      getR2SecretsForRedaction()
    );
    return NextResponse.json({ error: safeMsg }, { status: 500 });
  }
}

/**
 * 服务端中转上传兜底通道：
 * 当本地开发或生产 R2 存储桶尚未配置 CORS 导致浏览器预签名直传被拦截时，
 * 针对预占成功的草稿记录，通过服务端安全写入 R2 并立即完成校验与解析。
 */
export async function PUT(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { ok: false, error: "请先通过 GitHub 登录" },
      { status: 401 }
    );
  }

  const { id } = await context.params;
  const attachmentId = id?.trim();
  if (!attachmentId) {
    return NextResponse.json(
      { ok: false, error: "缺少附件 ID" },
      { status: 400 }
    );
  }

  const row = await getAgentAttachmentById(attachmentId);
  if (!row) {
    return NextResponse.json(
      { ok: false, error: "未找到对应的附件预占记录" },
      { status: 404 }
    );
  }
  if (row.user_id !== auth.user.id) {
    return NextResponse.json(
      { ok: false, error: "无权上传该附件" },
      { status: 403 }
    );
  }

  try {
    const arrayBuffer = await req.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    if (
      bytes.byteLength <= 0 ||
      bytes.byteLength > MAX_SINGLE_ATTACHMENT_BYTES ||
      bytes.byteLength > row.byte_size + 4096
    ) {
      return NextResponse.json(
        { ok: false, error: "上传文件大小与预占声明不一致" },
        { status: 400 }
      );
    }

    await putR2ObjectBytes({
      key: row.r2_key,
      bytes,
      contentType: row.mime_type,
    });

    const attachment = await finalizeAttachmentUpload({
      attachmentId: row.id,
      userId: auth.user.id,
    });

    return NextResponse.json({ ok: true, attachment });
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

    const classified = classifyAttachmentError(err);
    return NextResponse.json(
      { ok: false, error: classified.error },
      { status: classified.status }
    );
  }
}

export async function DELETE(_req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { ok: false, error: "请先通过 GitHub 登录" },
      { status: 401 }
    );
  }

  const { id } = await context.params;
  const attachmentId = id?.trim();
  if (!attachmentId) {
    return NextResponse.json(
      { ok: false, error: "缺少附件 ID" },
      { status: 400 }
    );
  }

  try {
    await deleteSingleAttachmentAndReleaseQuota({
      attachmentId,
      userId: auth.user.id,
    });
    return NextResponse.json({ ok: true, id: attachmentId });
  } catch (err) {
    const classified = classifyAttachmentError(err);
    return NextResponse.json(
      { ok: false, error: classified.error },
      { status: classified.status }
    );
  }
}
