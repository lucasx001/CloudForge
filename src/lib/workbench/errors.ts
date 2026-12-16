export function formatChatError(err: Error | undefined): string {
  if (!err) return "执行出错";
  const raw = err.message?.trim();
  if (!raw) return "执行出错";
  let message = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: string; message?: string };
    if (typeof parsed.error === "string" && parsed.error) {
      message = parsed.error;
    } else if (typeof parsed.message === "string" && parsed.message) {
      message = parsed.message;
    }
  } catch {
    // 非 JSON 字符串直接展示
  }

  const lower = message.toLowerCase();
  if (
    lower.includes("sandbox was not found") ||
    lower.includes("sandbox could not be reached") ||
    lower.includes("was killed or reached its timeout") ||
    lower.includes("may have been killed") ||
    lower.includes("reached its timeout") ||
    lower.includes("[unavailable]") ||
    lower.includes("http 503")
  ) {
    return "云端沙箱连接中断（可能因空闲超时释放、或运行高内存构建触发 OOM 退出）。请直接重试，系统将自动重建沙箱；若频繁在构建时出现，请确认 Vercel 与 Trigger.dev 均已配置 4GB 模板 E2B_TEMPLATE=cloudforge-sandbox。";
  }

  return message;
}
