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
    lower.includes("was killed or reached its timeout")
  ) {
    return "云端沙箱因长时间空闲已被自动回收，请直接重新发送或重试操作，系统将自动重建沙箱并恢复上下文。";
  }

  return message;
}
