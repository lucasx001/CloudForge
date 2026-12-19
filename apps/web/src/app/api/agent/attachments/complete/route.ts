import { NextResponse } from "next/server";
import { z } from "zod";
import {
  R2QuotaExceededError,
  finalizeAttachmentUpload,
} from "@/lib/attachments/quota";
import { getR2SecretsForRedaction } from "@/lib/attachments/r2-client";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { redactSecrets } from "@cloudforge/sandbox/types";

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

    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : "校验并解析上传附件失败",
      getR2SecretsForRedaction()
    );
    return NextResponse.json({ ok: false, error: safeMsg }, { status: 400 });
  }
}
