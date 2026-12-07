# CLAUDE.md

@AGENTS.md

## Quick Reminders for Claude Code

- **Package manager & checks**: Use `bun` (`bun install`, `bun run dev`, `bun run typecheck`, `bun run build`). There is no test runner or ESLint configured yet — always run `bun run typecheck` before finishing, and `bun run build` after route/UI changes.
- **Styling & AI UI**: Use **Tailwind CSS v4**, **shadcn/ui** (`src/components/ui/`), and **shadcn/ui AI Elements** (`src/components/ai-elements/` — `Conversation`, `Message`, `Reasoning`, `Tool`, `Plan`, `PromptInput`, `Suggestions`, `Shimmer`) for AI conversation UI. Keep Streamdown `@source` scans in `src/app/globals.css` and `TooltipProvider` in `src/app/layout.tsx`. Avoid raw inline styles.
- **Frontend–Backend Streaming**: Both `/api/agent/stream` and `/api/agent/resume` speak **Vercel AI SDK UI Message Stream** via `createUnifiedAgentUiStreamResponse` (`src/lib/code-agent/ui-stream.ts`) and shared `CloudForgeUIMessage` (`src/lib/chat/types.ts`), consumed on the client by `useChat` + `DefaultChatTransport`. Never reintroduce manual SSE framing/parsing.
- **State Management**: Use **Zustand** via the SSR-safe `<WorkbenchStoreProvider>` (`src/stores/workbench-store-provider.tsx`, `useWorkbenchStore`, `useWorkbenchStoreApi`) rather than `useState` for Next.js application state.
- **Database Migrations**: `src/lib/db/schema.ts` + `./drizzle/` are the single source of truth (no runtime `SCHEMA_STATEMENTS` auto-DDL). After modifying schema, run `bun run db:generate` and apply with `bun run db:migrate` (or `bun run db:push`). Use `DATABASE_URL` exclusively.
- **Keep LangGraph mode routing aligned**: `inferAutoMode` in `src/lib/unified-agent/graph.ts` is shared by `POST /api/agent/stream` and `routerNode`. Any change to auto-routing or mode handling must keep pre-flight validation, DB task tracking, and graph execution consistent.
- **Security invariants**:
  - Never persist GitHub Installation Tokens in DB, LangGraph state, or `.git/config` — only pass via `configurable.githubToken` and redact outputs with `redactSecrets()`.
  - Require `APP_ENCRYPTION_SECRET` for OAuth token encryption and `GITHUB_APP_WEBHOOK_SECRET` for webhook verification; do not add secret fallbacks or dev bypasses.
  - Never bypass `resolveRepoPath()` or `shellQuote()` in sandbox/git operations.
  - Keep `buildConversationalHistory()` sanitization intact so switching from `code` to `chat`/`plan` on the same `thread_id` does not break DeepSeek message validation.
- **Language**: Preserve Simplified Chinese (中文) for user-facing UI copy, system prompts, and error messages unless the user asks otherwise.
