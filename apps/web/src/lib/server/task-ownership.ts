/**
 * Agent 会话（agent_tasks）归属统一守卫。
 *
 * 背景：`agent_tasks.user_id` 在数据库层可空（`users` 删除后由外键 `set null` 置空），
 * 因此绝不能写成 `if (task.user_id && task.user_id !== userId)` —— 当 `user_id` 为 NULL 时
 * 条件会直接短路放行，导致任意登录用户都能读取他人仓库的文件树 / 源码 / diff 并对其 push、开 PR。
 *
 * 本守卫采用 fail-closed 语义：`user_id` 缺失等同于「不属于当前用户」。
 */

export interface AgentTaskOwnershipRow {
  user_id: string | null;
}

export type TaskAccessResult =
  | { ok: true }
  | { ok: false; status: 403 | 404; error: string };

export interface TaskAccessMessages {
  notFound?: string;
  forbidden?: string;
}

export function checkAgentTaskOwnership(
  task: AgentTaskOwnershipRow | null | undefined,
  userId: string,
  messages?: TaskAccessMessages
): TaskAccessResult {
  if (!task) {
    return {
      ok: false,
      status: 404,
      error: messages?.notFound ?? "会话不存在",
    };
  }
  if (!task.user_id || task.user_id !== userId) {
    return {
      ok: false,
      status: 403,
      error: messages?.forbidden ?? "无权访问该会话",
    };
  }
  return { ok: true };
}
