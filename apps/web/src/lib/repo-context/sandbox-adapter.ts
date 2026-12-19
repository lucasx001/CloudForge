import type { RepoContextAdapter } from "@cloudforge/repo-context";
import {
  type SandboxSession,
  isSandboxNotFoundError,
} from "@cloudforge/sandbox/types";

/**
 * 将 CloudForge SandboxSession 适配为 @cloudforge/repo-context 所需的 RepoContextAdapter。
 * 读取不存在的文件时返回 null，避免上层发现/加载逻辑因抛错中断；
 * 但遇到沙箱过期/不可达错误时继续向上抛出，避免误缓存空索引或吞掉沙箱重建机会。
 */
export function createSandboxRepoAdapter(
  session: SandboxSession
): RepoContextAdapter {
  return {
    rootDir: session.repoDir,
    async readFile(relPath: string): Promise<string | null> {
      try {
        return await session.readFile(relPath);
      } catch (err) {
        if (isSandboxNotFoundError(err)) {
          throw err;
        }
        return null;
      }
    },
    async exec(command: string, opts?: { timeoutMs?: number }) {
      const res = await session.exec(command, {
        cwd: session.repoDir,
        timeoutMs: opts?.timeoutMs ?? 20_000,
        maxOutputChars: 200_000,
      });
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
      };
    },
  };
}
