# CLAUDE.md

@AGENTS.md

## Quick Reminders for Claude Code

- **Package manager & checks**: Use `bun` (`bun install`, `bun run dev`, `bun run typecheck`, `bun run build`). There is no test runner or ESLint configured — always run `bun run typecheck` before finishing, and `bun run build` after route/UI/worker changes. Deploying worker changes locally is not required, but say so explicitly in your summary (CI deploys via `bun run trigger:deploy`).
- **Execution model is Trigger.dev, not Serverless SSE**: `/api/agent/stream` and `/api/agent/resume` only authenticate, validate, book-keep `agent_tasks`, and dispatch the `cloudforge-agent-turn` task (`src/trigger/agent-turn.ts`); the worker runs LangGraph and pipes `UIMessageChunk`s into `agentUiStream` (`src/trigger/streams.ts`). Never reintroduce long-lived SSE in a route, and never pass a GitHub token through the Trigger.dev payload — the worker mints it in memory.
- **Stream protocol is shared and typed**: any new part must be added to `CloudForgeDataParts` (`src/lib/chat/types.ts`) **and** emitted from `createUnifiedAgentUiStream` (`src/lib/code-agent/ui-stream.ts`), deciding explicitly whether it is persistent (`data-*` in `message.parts`) or `transient: true` (handled via `useChat({ onData })`). `hydrate.ts` must be able to rebuild persistent cards from checkpoints.
- **Graph edits stay inside the single graph**: `src/lib/unified-agent/graph.ts` has 11 nodes (`prepare_turn`, `ensure_workspace`, `agent`, `tools`, `ask_user`, `finalize_plan`, `plan_review`, `collect_diff`, `publish_approval`, `publish_pr`, `cleanup`). If you add a node or interrupt, update `routeAfter*`, `AgentInterruptPayload`/`AgentResumePayload`, `VALID_ACTIONS` in `src/app/api/agent/resume/route.ts`, the resume dispatch allow-list in `agent-turn.ts`, and the corresponding `*-card.tsx` UI in the same change.
- **Styling & AI UI**: Use **Tailwind CSS v4**, **shadcn/ui** (`src/components/ui/`), and **shadcn/ui AI Elements** (`src/components/ai-elements/`) for AI conversation UI. Keep Streamdown `@source` scans in `src/app/globals.css` and `TooltipProvider` + `WorkbenchStoreProvider` in `src/app/layout.tsx`. Avoid raw inline styles.
- **State Management**: Use **Zustand** via the SSR-safe `<WorkbenchStoreProvider>` (`useWorkbenchStore`, `useWorkbenchStoreApi`) rather than `useState` for application state; streaming orchestration belongs in `src/hooks/use-workbench-chat.ts` + `TriggerChatTransport`.
- **Database Migrations**: `src/lib/db/schema.ts` + `./drizzle/` are the single source of truth (no runtime auto-DDL). After modifying the schema, run `bun run db:generate` and apply with `bun run db:migrate` (or `db:push`). Use `DATABASE_URL` exclusively.
- **Session/run bookkeeping**: whenever you change dispatch or resume logic, keep `setAgentTaskActiveRun` / `clearAgentTaskActiveRun` (with `expectedRunId`), the 409 active-Run guard, and `active_run_base_msg_count` hydration truncation consistent — they are what makes refresh/reconnect and stop/cancel correct.
- **Security invariants** (never bypass):
  - Never persist GitHub Installation Tokens in DB, LangGraph state, `.git/config`, or Trigger.dev payloads — pass only via `configurable.githubToken` and redact with `redactSecrets()`.
  - Require `APP_ENCRYPTION_SECRET` for OAuth token encryption and `GITHUB_APP_WEBHOOK_SECRET` for webhook verification; no secret fallbacks or dev bypasses.
  - Never bypass `resolveRepoPath()` or `shellQuote()` in sandbox/git operations.
  - Keep `sanitizeAgentMessages()` / `buildToolFreeHistory()` intact so mixed tool-call history never breaks DeepSeek validation.
- **Language**: Preserve Simplified Chinese (中文) for user-facing UI copy, system prompts, and error messages unless the user asks otherwise.
