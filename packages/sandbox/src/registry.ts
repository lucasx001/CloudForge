import { E2BSandboxProvider } from "./e2b-provider";
import {
  type CreateSandboxOptions,
  type SandboxProvider,
  type SandboxSession,
  isSandboxNotFoundError,
  resolveSandboxAutoPauseEnabled,
  resolveSandboxTimeoutMs,
} from "./types";

interface ManagedSession {
  session: SandboxSession;
  cleanupTimer: ReturnType<typeof setTimeout>;
}

function resolveSessionIdleTtlMs(): number {
  return Math.max(4 * 60 * 1000, resolveSandboxTimeoutMs() - 2 * 60 * 1000);
}

const globalForSandbox = globalThis as unknown as {
  __codeAgentProvider?: SandboxProvider;
  __codeAgentSessions?: Map<string, ManagedSession>;
};

function getSessionsMap(): Map<string, ManagedSession> {
  if (!globalForSandbox.__codeAgentSessions) {
    globalForSandbox.__codeAgentSessions = new Map();
  }
  return globalForSandbox.__codeAgentSessions;
}

export function getSandboxProvider(): SandboxProvider {
  if (!globalForSandbox.__codeAgentProvider) {
    globalForSandbox.__codeAgentProvider = new E2BSandboxProvider();
  }
  return globalForSandbox.__codeAgentProvider;
}

function registerSession(threadId: string, session: SandboxSession): void {
  const map = getSessionsMap();
  const existing = map.get(threadId);
  if (existing) {
    clearTimeout(existing.cleanupTimer);
  }

  const cleanupTimer = setTimeout(() => {
    if (resolveSandboxAutoPauseEnabled()) {
      void pauseSandboxSession(threadId);
    } else {
      void destroySandboxSession(threadId);
    }
  }, resolveSessionIdleTtlMs());

  map.set(threadId, { session, cleanupTimer });
}

/**
 * 暂停并从当前进程内存缓存中移除沙箱句柄，保留远端磁盘/内存快照以便后续快速自动恢复。
 */
export async function pauseSandboxSession(threadId: string): Promise<void> {
  const map = getSessionsMap();
  const entry = map.get(threadId);
  if (!entry) return;
  clearTimeout(entry.cleanupTimer);
  map.delete(threadId);
  try {
    await entry.session.pause();
  } catch {
    // 沙箱可能已自动暂停或过期，忽略非致命报错
  }
}

export async function deleteSandboxSnapshot(
  snapshotId: string
): Promise<boolean> {
  const trimmed = snapshotId.trim();
  if (!trimmed) return false;
  try {
    const provider = getSandboxProvider();
    if (!provider.deleteSnapshot) return false;
    return await provider.deleteSnapshot(trimmed);
  } catch {
    return false;
  }
}

/**
 * 仅从当前进程内存缓存中移除已失效的沙箱句柄（不重复触发远端 kill）。
 */
export function evictSandboxSession(threadId: string): void {
  const map = getSessionsMap();
  const entry = map.get(threadId);
  if (!entry) return;
  clearTimeout(entry.cleanupTimer);
  map.delete(threadId);
}

export async function createSandboxSession(
  threadId: string,
  opts?: CreateSandboxOptions
): Promise<SandboxSession> {
  const provider = getSandboxProvider();
  const session = await provider.create({
    ...opts,
    metadata: {
      threadId,
      app: "cloudforge",
      ...opts?.metadata,
    },
  });
  registerSession(threadId, session);
  return session;
}

export async function getOrConnectSandboxSession(
  threadId: string,
  sandboxId?: string,
  opts?: { forceKeepAlive?: boolean }
): Promise<SandboxSession> {
  const existing = getSessionsMap().get(threadId);
  if (existing && (!sandboxId || existing.session.id === sandboxId)) {
    try {
      // 顺延远端 E2B 沙箱超时（内部节流，默认每 2 分钟最多续期一次），同时探测沙箱是否仍存活
      await existing.session.keepAlive(undefined, {
        force: opts?.forceKeepAlive,
      });
      registerSession(threadId, existing.session);
      return existing.session;
    } catch (err) {
      if (isSandboxNotFoundError(err)) {
        evictSandboxSession(threadId);
      }
      throw err;
    }
  }

  if (existing && sandboxId && existing.session.id !== sandboxId) {
    evictSandboxSession(threadId);
  }

  if (!sandboxId) {
    throw new Error(`找不到 threadId=${threadId} 对应的云端沙箱会话`);
  }

  // Vercel Serverless 跨实例场景：通过持久化在 Postgres 中的 sandboxId 直接重连同一个云端沙箱
  const provider = getSandboxProvider();
  const reconnected = await provider.connect(sandboxId);
  registerSession(threadId, reconnected);
  return reconnected;
}

export async function destroySandboxSession(
  threadId: string,
  persistedSandboxId?: string | null
): Promise<void> {
  const map = getSessionsMap();
  const entry = map.get(threadId);
  if (entry) {
    clearTimeout(entry.cleanupTimer);
    map.delete(threadId);
    await entry.session.kill();
    return;
  }

  // Serverless 跨实例销毁：若当前实例内存里没有，但 DB 中记录了 sandboxId，则远程重连并销毁
  if (persistedSandboxId) {
    try {
      const provider = getSandboxProvider();
      const remote = await provider.connect(persistedSandboxId);
      await remote.kill();
    } catch {
      // 沙箱可能已超时自动销毁
    }
  }
}
