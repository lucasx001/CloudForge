import { E2BSandboxProvider } from "@/lib/sandbox/e2b-provider";
import type {
  CreateSandboxOptions,
  SandboxProvider,
  SandboxSession,
} from "@/lib/sandbox/types";

interface ManagedSession {
  session: SandboxSession;
  cleanupTimer: ReturnType<typeof setTimeout>;
}

const SESSION_IDLE_TTL_MS = 14 * 60 * 1000;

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

/**
 * 供自动化测试或未来切换 Daytona / Docker Provider 使用。
 */
export function setSandboxProvider(provider: SandboxProvider): void {
  globalForSandbox.__codeAgentProvider = provider;
}

function registerSession(threadId: string, session: SandboxSession): void {
  const map = getSessionsMap();
  const existing = map.get(threadId);
  if (existing) {
    clearTimeout(existing.cleanupTimer);
  }

  const cleanupTimer = setTimeout(() => {
    void destroySandboxSession(threadId);
  }, SESSION_IDLE_TTL_MS);

  map.set(threadId, { session, cleanupTimer });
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
  sandboxId?: string
): Promise<SandboxSession> {
  const existing = getSessionsMap().get(threadId);
  if (existing) {
    registerSession(threadId, existing.session);
    return existing.session;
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
  fallbackSandboxId?: string | null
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
  if (fallbackSandboxId) {
    try {
      const provider = getSandboxProvider();
      const remote = await provider.connect(fallbackSandboxId);
      await remote.kill();
    } catch {
      // 沙箱可能已超时自动销毁
    }
  }
}
