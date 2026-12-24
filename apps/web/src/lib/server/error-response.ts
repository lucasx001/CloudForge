import { redactSecrets } from "@cloudforge/sandbox/types";

/**
 * 服务端统一脱敏密钥集合：只收集当前进程内实际存在的环境变量。
 * 任何可能把 git / 沙箱 / 上游服务原始错误回传给浏览器的路径都必须过这里。
 */
export function getServerRedactionSecrets(
  extra?: Array<string | null | undefined>
): Array<string | null | undefined> {
  return [
    ...(extra ?? []),
    process.env.E2B_API_KEY,
    process.env.GITHUB_APP_CLIENT_SECRET,
    process.env.DEEPSEEK_API_KEY,
    process.env.TRIGGER_SECRET_KEY,
  ];
}

/**
 * 生成可安全返回给浏览器的错误文案（先脱敏，再兜底）。
 */
export function toSafeErrorMessage(
  err: unknown,
  fallback: string,
  extra?: Array<string | null | undefined>
): string {
  const raw = err instanceof Error ? err.message : "";
  return redactSecrets(raw.trim() || fallback, getServerRedactionSecrets(extra));
}

/**
 * 上游 / 未知异常的中文概括：只截取首行第一个全角冒号前的中文前缀，
 * 避免把命令回显、内部主机名、堆栈等细节直接透给客户端。
 */
export function summarizeUpstreamError(
  err: unknown,
  fallback: string,
  extra?: Array<string | null | undefined>
): string {
  const safe = toSafeErrorMessage(err, fallback, extra);
  const firstLine = safe.split(/\r?\n/)[0]?.trim() ?? "";
  const separatorIndex = firstLine.indexOf("：");
  const head = (separatorIndex > 0
    ? firstLine.slice(0, separatorIndex)
    : firstLine
  ).slice(0, 120);
  return /[\u4e00-\u9fa5]/.test(head) ? `${head}，请稍后重试` : fallback;
}
