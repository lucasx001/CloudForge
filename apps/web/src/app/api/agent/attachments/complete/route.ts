import { NextResponse } from "next/server";
import { z } from "zod";
import {
  R2QuotaExceededError,
  finalizeAttachmentUpload,
} from "@/lib/attachments/quota";
import { getR2SecretsForRedaction } from "@/lib/attachments/r2-client";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { toSafeErrorMessage } from "@/lib/server/error-response";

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

const completeInputSchema = z.object({
  attachmentId: z.string().trim().min(1, "缺少附件 ID"),
});

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { ok: false, error: "请先通过 GitHub 登录" },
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

  const parsed = completeInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: parsed.error.issues[0]?.message || "缺少附件 ID",
      },
      { status: 400 }
    );
  }

  try {
    const attachment = await finalizeAttachmentUpload({
      attachmentId: parsed.data.attachmentId,
      userId: auth.user.id,
    });

    return NextResponse.json({
      ok: true,
      attachment,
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

    const classified = classifyAttachmentError(err);
    return NextResponse.json(
      { ok: false, error: classified.error },
      { status: classified.status }
    );
  }
}
