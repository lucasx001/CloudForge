import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { getDrizzleDb } from "@/lib/db/drizzle";
import { isDatabaseConfigured, withPgRetry } from "@/lib/db/pool";
import {
  type AgentAttachmentRow,
  type AgentTaskRow,
  type InstallationRow,
  type R2BucketQuotaRow,
  type UserRow,
  agentAttachments,
  agentTasks,
  githubInstallations,
  oauthStates,
  r2BucketQuotas,
  sessions,
  users,
} from "@/lib/db/schema";

export type {
  AgentAttachmentRow,
  AgentTaskRow,
  InstallationRow,
  R2BucketQuotaRow,
  UserRow,
};
export { isDatabaseConfigured };

export interface SessionWithUserRow extends UserRow {
  session_expires_at: number;
}

export async function upsertUser(params: {
  githubUserId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: number | null;
}): Promise<UserRow> {
  const db = getDrizzleDb();
  const now = Date.now();
  const id = crypto.randomUUID();

  const [row] = await db
    .insert(users)
    .values({
      id,
      github_user_id: params.githubUserId,
      login: params.login,
      name: params.name,
      avatar_url: params.avatarUrl,
      email: params.email,
      access_token_enc: params.accessTokenEnc,
      refresh_token_enc: params.refreshTokenEnc,
      token_expires_at: params.tokenExpiresAt,
      created_at: now,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: users.github_user_id,
      set: {
        login: params.login,
        name: params.name,
        avatar_url: params.avatarUrl,
        email: params.email,
        access_token_enc: params.accessTokenEnc,
        refresh_token_enc: params.refreshTokenEnc,
        token_expires_at: params.tokenExpiresAt,
        updated_at: now,
      },
    })
    .returning();

  return row;
}

export async function getUserById(userId: string): Promise<UserRow | null> {
  if (!isDatabaseConfigured()) return null;
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateUserTokens(params: {
  userId: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: number | null;
}): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(users)
    .set({
      access_token_enc: params.accessTokenEnc,
      refresh_token_enc: params.refreshTokenEnc,
      token_expires_at: params.tokenExpiresAt,
      updated_at: Date.now(),
    })
    .where(eq(users.id, params.userId));
}

export async function insertSession(params: {
  sessionId: string;
  userId: string;
  expiresAt: number;
}): Promise<void> {
  const db = getDrizzleDb();
  const now = Date.now();
  await db.delete(sessions).where(lt(sessions.expires_at, now));
  await db.insert(sessions).values({
    id: params.sessionId,
    user_id: params.userId,
    expires_at: params.expiresAt,
    created_at: now,
  });
}

export async function getSessionWithUser(
  sessionId: string
): Promise<SessionWithUserRow | null> {
  if (!isDatabaseConfigured()) return null;
  const db = getDrizzleDb();

  const rows = await withPgRetry(() =>
    db
      .select({
        user: users,
        session_expires_at: sessions.expires_at,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.user_id))
      .where(eq(sessions.id, sessionId))
      .limit(1)
  );

  if (rows.length === 0) return null;
  return {
    ...rows[0].user,
    session_expires_at: rows[0].session_expires_at,
  };
}

export async function deleteSessionById(sessionId: string): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

export async function saveOAuthState(
  state: string,
  returnTo = "/"
): Promise<void> {
  const db = getDrizzleDb();
  const now = Date.now();
  await db.delete(oauthStates).where(lt(oauthStates.expires_at, now));
  await db.insert(oauthStates).values({
    state,
    return_to: returnTo,
    expires_at: now + 10 * 60 * 1000,
  });
}

export async function consumeOAuthState(
  state: string
): Promise<{ returnTo: string } | null> {
  const db = getDrizzleDb();
  const now = Date.now();

  const deleted = await db
    .delete(oauthStates)
    .where(eq(oauthStates.state, state))
    .returning({
      returnTo: oauthStates.return_to,
      expiresAt: oauthStates.expires_at,
    });

  if (deleted.length === 0) return null;
  if (deleted[0].expiresAt < now) return null;
  return { returnTo: deleted[0].returnTo };
}

export async function replaceUserInstallations(
  userId: string,
  installations: Array<{
    installationId: number;
    accountLogin: string;
    accountType: string;
    accountAvatarUrl: string | null;
    repositorySelection: string;
  }>
): Promise<void> {
  const db = getDrizzleDb();
  const now = Date.now();

  await db.transaction(async (tx) => {
    await tx
      .delete(githubInstallations)
      .where(eq(githubInstallations.user_id, userId));

    for (const item of installations) {
      await tx
        .insert(githubInstallations)
        .values({
          installation_id: item.installationId,
          user_id: userId,
          account_login: item.accountLogin,
          account_type: item.accountType,
          account_avatar_url: item.accountAvatarUrl,
          repository_selection: item.repositorySelection,
          created_at: now,
          updated_at: now,
        })
        .onConflictDoUpdate({
          target: githubInstallations.installation_id,
          set: {
            user_id: userId,
            account_login: item.accountLogin,
            account_type: item.accountType,
            account_avatar_url: item.accountAvatarUrl,
            repository_selection: item.repositorySelection,
            updated_at: now,
          },
        });
    }
  });
}

export async function listUserInstallations(
  userId: string
): Promise<InstallationRow[]> {
  if (!isDatabaseConfigured()) return [];
  const db = getDrizzleDb();
  return withPgRetry(() =>
    db
      .select()
      .from(githubInstallations)
      .where(eq(githubInstallations.user_id, userId))
      .orderBy(desc(githubInstallations.updated_at))
  );
}

export async function deleteInstallationById(
  installationId: number
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  await db
    .delete(githubInstallations)
    .where(eq(githubInstallations.installation_id, installationId));
}

export async function upsertAgentTask(params: {
  id: string;
  userId: string | null;
  repoFullName: string;
  baseBranch?: string | null;
  workBranch?: string | null;
  sandboxId?: string | null;
  taskPrompt: string;
  status: string;
  prUrl?: string | null;
  prNumber?: number | null;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  const now = Date.now();

  await db
    .insert(agentTasks)
    .values({
      id: params.id,
      user_id: params.userId,
      repo_full_name: params.repoFullName,
      base_branch: params.baseBranch ?? null,
      work_branch: params.workBranch ?? null,
      sandbox_id: params.sandboxId ?? null,
      task_prompt: params.taskPrompt,
      status: params.status,
      pr_url: params.prUrl ?? null,
      pr_number: params.prNumber ?? null,
      created_at: now,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: agentTasks.id,
      set: {
        base_branch: sql`COALESCE(EXCLUDED.base_branch, ${agentTasks.base_branch})`,
        work_branch: sql`COALESCE(EXCLUDED.work_branch, ${agentTasks.work_branch})`,
        sandbox_id: sql`COALESCE(EXCLUDED.sandbox_id, ${agentTasks.sandbox_id})`,
        task_prompt: sql`CASE WHEN ${agentTasks.task_prompt} = '' OR ${agentTasks.task_prompt} = '新会话' THEN EXCLUDED.task_prompt ELSE ${agentTasks.task_prompt} END`,
        status: params.status,
        pr_url: sql`COALESCE(EXCLUDED.pr_url, ${agentTasks.pr_url})`,
        pr_number: sql`COALESCE(EXCLUDED.pr_number, ${agentTasks.pr_number})`,
        updated_at: now,
      },
    });
}

export async function updateAgentTaskStatus(params: {
  id: string;
  status: string;
  baseBranch?: string;
  workBranch?: string;
  sandboxId?: string | null;
  taskPrompt?: string;
  activeRunId?: string | null;
  activeRunBaseMsgCount?: number | null;
  activeRunUserPrompt?: string | null;
  prUrl?: string;
  prNumber?: number;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();

  await db
    .update(agentTasks)
    .set({
      status: params.status,
      ...(params.baseBranch !== undefined
        ? { base_branch: params.baseBranch }
        : {}),
      ...(params.workBranch !== undefined
        ? { work_branch: params.workBranch }
        : {}),
      ...(params.sandboxId !== undefined
        ? { sandbox_id: params.sandboxId }
        : {}),
      ...(params.taskPrompt !== undefined
        ? { task_prompt: params.taskPrompt }
        : {}),
      ...(params.activeRunId !== undefined
        ? { active_run_id: params.activeRunId }
        : {}),
      ...(params.activeRunBaseMsgCount !== undefined
        ? { active_run_base_msg_count: params.activeRunBaseMsgCount }
        : {}),
      ...(params.activeRunUserPrompt !== undefined
        ? { active_run_user_prompt: params.activeRunUserPrompt }
        : {}),
      ...(params.prUrl !== undefined ? { pr_url: params.prUrl } : {}),
      ...(params.prNumber !== undefined ? { pr_number: params.prNumber } : {}),
      updated_at: Date.now(),
    })
    .where(eq(agentTasks.id, params.id));
}

export async function setAgentTaskActiveRun(params: {
  id: string;
  runId: string;
  baseMsgCount?: number | null;
  userPrompt?: string | null;
  status?: string;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  await db
    .update(agentTasks)
    .set({
      active_run_id: params.runId,
      ...(params.baseMsgCount !== undefined
        ? { active_run_base_msg_count: params.baseMsgCount }
        : {}),
      ...(params.userPrompt !== undefined
        ? { active_run_user_prompt: params.userPrompt }
        : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      updated_at: Date.now(),
    })
    .where(eq(agentTasks.id, params.id));
}

export async function clearAgentTaskActiveRun(params: {
  id: string;
  expectedRunId?: string;
  status?: string;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  const condition = params.expectedRunId
    ? sql`${agentTasks.id} = ${params.id} AND (${agentTasks.active_run_id} = ${params.expectedRunId} OR ${agentTasks.active_run_id} IS NULL)`
    : eq(agentTasks.id, params.id);

  await db
    .update(agentTasks)
    .set({
      active_run_id: null,
      active_run_base_msg_count: null,
      active_run_user_prompt: null,
      ...(params.status !== undefined ? { status: params.status } : {}),
      updated_at: Date.now(),
    })
    .where(condition);
}

export async function getAgentTaskByActiveRunId(
  runId: string
): Promise<AgentTaskRow | null> {
  if (!isDatabaseConfigured()) return null;
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(agentTasks)
    .where(eq(agentTasks.active_run_id, runId))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateAgentTaskPromptIfDefault(
  id: string,
  prompt: string
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const trimmed = prompt.trim();
  if (!trimmed) return;
  const db = getDrizzleDb();
  await db
    .update(agentTasks)
    .set({
      task_prompt: sql`CASE WHEN ${agentTasks.task_prompt} = '' OR ${agentTasks.task_prompt} = '新会话' THEN ${trimmed.slice(0, 120)} ELSE ${agentTasks.task_prompt} END`,
      updated_at: Date.now(),
    })
    .where(eq(agentTasks.id, id));
}

export async function deleteAgentTaskById(id: string): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const db = getDrizzleDb();
  await db.delete(agentTasks).where(eq(agentTasks.id, id));
}

export async function getAgentTaskById(id: string): Promise<AgentTaskRow | null> {
  if (!isDatabaseConfigured()) return null;
  const db = getDrizzleDb();
  const rows = await withPgRetry(() =>
    db
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.id, id))
      .limit(1)
  );
  return rows[0] ?? null;
}

export async function findAgentTasksByPr(
  repoFullName: string,
  prNumber: number
): Promise<AgentTaskRow[]> {
  if (!isDatabaseConfigured()) return [];
  const normalizedRepo = repoFullName.trim().toLowerCase();
  if (!normalizedRepo || !Number.isFinite(prNumber) || prNumber <= 0) {
    return [];
  }
  const db = getDrizzleDb();
  return db
    .select()
    .from(agentTasks)
    .where(
      sql`LOWER(${agentTasks.repo_full_name}) = ${normalizedRepo} AND ${agentTasks.pr_number} = ${prNumber}`
    );
}

export async function listRecentAgentTasks(
  userId?: string | null,
  limit = 30
): Promise<AgentTaskRow[]> {
  if (!isDatabaseConfigured()) return [];
  const db = getDrizzleDb();

  if (userId) {
    return withPgRetry(() =>
      db
        .select()
        .from(agentTasks)
        .where(eq(agentTasks.user_id, userId))
        .orderBy(desc(agentTasks.updated_at))
        .limit(limit)
    );
  }

  return withPgRetry(() =>
    db
      .select()
      .from(agentTasks)
      .orderBy(desc(agentTasks.updated_at))
      .limit(limit)
  );
}

export async function getAgentAttachmentById(
  id: string
): Promise<AgentAttachmentRow | null> {
  if (!isDatabaseConfigured()) return null;
  const trimmed = id.trim();
  if (!trimmed) return null;
  const db = getDrizzleDb();
  const rows = await withPgRetry(() =>
    db
      .select()
      .from(agentAttachments)
      .where(eq(agentAttachments.id, trimmed))
      .limit(1)
  );
  return rows[0] ?? null;
}

export async function getReadyAttachmentsByIdsForThread(params: {
  threadId: string;
  userId?: string;
  attachmentIds: string[];
}): Promise<AgentAttachmentRow[]> {
  if (!isDatabaseConfigured()) return [];
  const uniqueIds = Array.from(
    new Set(params.attachmentIds.map((id) => id.trim()).filter(Boolean))
  );
  if (!params.threadId.trim() || uniqueIds.length === 0) return [];

  const db = getDrizzleDb();
  const conditions = [
    eq(agentAttachments.thread_id, params.threadId.trim()),
    eq(agentAttachments.status, "ready"),
    inArray(agentAttachments.id, uniqueIds),
  ];
  if (params.userId?.trim()) {
    conditions.push(eq(agentAttachments.user_id, params.userId.trim()));
  }

  const rows = await withPgRetry(() =>
    db
      .select()
      .from(agentAttachments)
      .where(and(...conditions))
      .orderBy(asc(agentAttachments.created_at))
  );

  // 按调用方传入的 attachmentIds 顺序稳定返回
  const orderMap = new Map(uniqueIds.map((id, idx) => [id, idx]));
  return rows.toSorted(
    (a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0)
  );
}

export async function listReadyThreadAttachments(
  threadId: string
): Promise<AgentAttachmentRow[]> {
  if (!isDatabaseConfigured()) return [];
  const trimmed = threadId.trim();
  if (!trimmed) return [];
  const db = getDrizzleDb();
  return withPgRetry(() =>
    db
      .select()
      .from(agentAttachments)
      .where(
        and(
          eq(agentAttachments.thread_id, trimmed),
          eq(agentAttachments.status, "ready")
        )
      )
      .orderBy(asc(agentAttachments.created_at))
  );
}

export async function listAllThreadAttachments(
  threadId: string
): Promise<AgentAttachmentRow[]> {
  if (!isDatabaseConfigured()) return [];
  const trimmed = threadId.trim();
  if (!trimmed) return [];
  const db = getDrizzleDb();
  return withPgRetry(() =>
    db
      .select()
      .from(agentAttachments)
      .where(eq(agentAttachments.thread_id, trimmed))
      .orderBy(asc(agentAttachments.created_at))
  );
}

export async function listStaleUploadingAttachments(
  beforeTimestamp: number,
  limit = 50
): Promise<AgentAttachmentRow[]> {
  if (!isDatabaseConfigured()) return [];
  const db = getDrizzleDb();
  return db
    .select()
    .from(agentAttachments)
    .where(
      and(
        eq(agentAttachments.status, "uploading"),
        lt(agentAttachments.created_at, beforeTimestamp)
      )
    )
    .limit(limit);
}

export async function getBucketTrackedUsageStats(bucketName: string): Promise<{
  trackedUsedBytes: number;
  reservedBytes: number;
  readyCount: number;
  knownKeys: Set<string>;
}> {
  if (!isDatabaseConfigured()) {
    return {
      trackedUsedBytes: 0,
      reservedBytes: 0,
      readyCount: 0,
      knownKeys: new Set(),
    };
  }
  const db = getDrizzleDb();
  const rows = await db
    .select({
      r2Key: agentAttachments.r2_key,
      byteSize: agentAttachments.byte_size,
      status: agentAttachments.status,
    })
    .from(agentAttachments)
    .where(eq(agentAttachments.r2_bucket, bucketName));

  let trackedUsedBytes = 0;
  let reservedBytes = 0;
  let readyCount = 0;
  const knownKeys = new Set<string>();

  for (const row of rows) {
    knownKeys.add(row.r2Key);
    if (row.status === "ready") {
      trackedUsedBytes += row.byteSize;
      readyCount += 1;
    } else if (row.status === "uploading") {
      reservedBytes += row.byteSize;
    }
  }

  return {
    trackedUsedBytes,
    reservedBytes,
    readyCount,
    knownKeys,
  };
}

export { agentAttachments, r2BucketQuotas };
