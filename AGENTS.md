# AGENTS.md

This file provides guidance for AI coding agents working in the **CloudForge** repository.

## Project Overview

**CloudForge** is a web-based Cloud Coding Agent (similar to OpenAI Codex Cloud) built with **Next.js (App Router) + LangGraph + E2B Firecracker Sandboxes + Neon PostgreSQL + Drizzle ORM + DeepSeek**.

Within a single persistent conversation (`thread_id`), users can switch between or auto-route across three workflows sharing unified context:
1. **Chat (`chat`)** — Multi-turn technical Q&A with SSE streaming.
2. **Plan & Solve (`plan`)** — Multi-step task decomposition, iterative step execution, and final synthesis (written back into shared message history so coding turns can execute the plan directly).
3. **Cloud Coding (`code`)** — Provisions or reuses an isolated E2B Firecracker MicroVM, clones a GitHub repo onto a `codex/<shortId>` branch, autonomously explores/edits/verifies code via 7 sandbox tools, pauses via LangGraph `interrupt()` for Human-in-the-Loop Unified Diff review, and supports creating a GitHub PR, iterating in the same sandbox, or finishing & cleaning up.

---

## Tech Stack & Key Conventions

- **Runtime / Package Manager**: Bun (`bun.lock`, `type: "module"`), TypeScript (`strict: true`, path alias `@/*` -> `./src/*`).
- **Web Framework**: Next.js 16 (App Router) + React 19.
  - All API routes explicitly export `runtime = "nodejs"` and `dynamic = "force-dynamic"`.
  - Long-lived SSE routes (`/api/agent/stream`, `/api/agent/resume`) also export `maxDuration = 300` for Vercel Serverless.
  - **Styling & AI UI**: **Tailwind CSS v4** (`postcss.config.mjs` with `@tailwindcss/postcss`, dark theme CSS tokens + Streamdown `@source` scans in `src/app/globals.css`) + **shadcn/ui** (`components.json`, New York style, `src/components/ui/`, `src/lib/utils.ts` `cn()`, `lucide-react`, `radix-ui`) + **shadcn/ui AI Elements** (`src/components/ai-elements/`: `conversation`, `message`, `reasoning`, `tool`, `plan`, `suggestion`, `shimmer`, `code-block`, `prompt-input`). Prefer AI Elements for any AI conversation / agentic UI and avoid raw inline styles.
- **Frontend–Backend Streaming**: **Vercel AI SDK v7** (`ai` `createUIMessageStream` / `createUIMessageStreamResponse` + `@ai-sdk/react` `useChat` + `DefaultChatTransport`) with shared typed `CloudForgeUIMessage` (`src/lib/chat/types.ts`) bridging LangGraph's `["custom", "messages", "updates"]` stream into native UI Message Stream parts (`text`, `reasoning`, `dynamic-tool`, `data-status`, `data-plan`, `data-pr`, plus transient side-panel/session events).
- **Client State Management**: **Zustand v5** (`zustand/vanilla` `createStore` + React Context `<WorkbenchStoreProvider>` mounted in `src/app/layout.tsx`) for SSR-safe Next.js App Router state management (`src/stores/`). Prefer Zustand store selectors (`useWorkbenchStore` + `useShallow`) and actions (`useWorkbenchStoreApi().getState()`) instead of scattering local `useState` across application pages/components.
- **Agent Orchestration**: `@langchain/langgraph` (`StateGraph`, `StateSchema`, `MessagesValue`, `interrupt`, `Command`) + `@langchain/langgraph-checkpoint-postgres` (`PostgresSaver`, gracefully falling back to `MemorySaver` when `DATABASE_URL` is unset).
- **LLM**: DeepSeek via `@langchain/openai` (`ChatOpenAI` with `useResponsesApi: false`, default model `deepseek-flash`, base URL `https://api.deepseek.com`). Supports both `content` and `additional_kwargs.reasoning_content`.
- **Cloud Sandbox**: `e2b` (`Sandbox.create` / `Sandbox.connect`, 15 min VM timeout, 14 min idle cleanup timer) behind the pluggable `SandboxProvider` / `SandboxSession` abstraction (`src/lib/sandbox/`).
- **Database**: Neon PostgreSQL via `pg.Pool` (PgBouncer-friendly: `max: 5`, `idleTimeoutMillis: 20_000`) shared by both Drizzle ORM (`drizzle-orm/node-postgres`) and LangGraph `PostgresSaver`.
- **Validation**: `zod` v4.
- **Markdown & Diff Rendering**: AI Elements `MessageResponse` / `ReasoningContent` powered by `streamdown` (`@streamdown/code`, `@streamdown/cjk`, `@streamdown/math`, `@streamdown/mermaid`, Shiki highlighting) and custom `DiffViewer`.
- **UI Copy Language**: User-facing strings, prompts, and status messages are in Simplified Chinese (中文).

---

## Development Commands

```bash
bun install           # Install dependencies
bun run dev           # Start Next.js dev server on http://localhost:3000
bun run build         # Production build
bun run start         # Start production server on port 3000
bun run typecheck     # Run TypeScript check (tsc --noEmit)
bun run db:generate   # Generate Drizzle SQL migrations into ./drizzle
bun run db:migrate    # Apply Drizzle SQL migrations to Neon PostgreSQL
bun run db:push       # Push Drizzle schema directly to Neon PostgreSQL
bun run db:studio     # Open Drizzle Studio
```

> **Verification**: There is currently no automated test runner or linter configured in `package.json`. Always run `bun run typecheck` after making changes, and `bun run build` when modifying Next.js routes, pages, or components.

---

## Repository Structure

```text
.
├── components.json                       # shadcn/ui configuration (New York style, Slate dark theme)
├── drizzle/                              # Drizzle Kit generated SQL migrations & metadata
├── drizzle.config.ts                     # Drizzle Kit config (schema: src/lib/db/schema.ts)
├── next.config.ts                        # Next.js config
├── postcss.config.mjs                    # PostCSS config (@tailwindcss/postcss)
├── src/
│   ├── app/
│   │   ├── layout.tsx                    # Root layout (lang="zh-CN", dark theme class)
│   │   ├── globals.css                   # Tailwind v4 + shadcn/ui dark theme tokens & Shiki pre reset
│   │   ├── page.tsx                      # Server Component route entry rendering <WorkbenchShell />
│   │   └── api/
│   │       ├── agent/
│   │       │   ├── stream/route.ts       # POST: start/continue unified SSE turn; DELETE: stop & destroy sandbox
│   │       │   ├── resume/route.ts       # POST: resume LangGraph interrupt (approve_pr | revise | finish)
│   │       │   └── tasks/route.ts        # GET: list recent agent_tasks
│   │       ├── auth/
│   │       │   ├── github/login/route.ts     # GET: initiate GitHub OAuth + store CSRF oauth_states
│   │       │   ├── github/callback/route.ts  # GET: exchange code, sync installations, set HttpOnly session cookie
│   │       │   ├── me/route.ts               # GET: config diagnostics, current user & installations
│   │       │   └── logout/route.ts           # POST: delete DB session & clear cookie
│   │       └── github/
│   │           ├── repos/route.ts        # GET: sync & list user's GitHub App authorized repos
│   │           └── webhook/route.ts      # POST: HMAC-SHA256 verified installation delete/suspend handler
│   ├── components/
│   │   ├── ai-elements/                  # shadcn/ui AI Elements (conversation, message, reasoning, tool, plan, suggestion, shimmer, code-block, prompt-input)
│   │   ├── ui/                           # shadcn/ui primitives (button, badge, input, textarea, select, card, alert, collapsible, tooltip, etc.)
│   │   ├── workbench/                    # Modular workbench shell, store-bound containers & reusable store-agnostic UI widgets
│   │   ├── TimelineRow.tsx               # Memoized timeline row renderer (dynamically imported + preloaded via ConversationTimeline)
│   │   └── DiffViewer.tsx                # Store-agnostic Diff viewer backed by lazily-loaded @pierre/diffs (Unified/Split, wrap, syntax + word-level diff)
│   ├── hooks/
│   │   ├── use-auth-bootstrap.ts         # Once-per-app-load OAuth callback notice & session bootstrap
│   │   └── use-workbench-chat.ts         # AI SDK useChat + DefaultChatTransport + stream/resume/stop/reset orchestration
│   ├── stores/
│   │   ├── types.ts                      # WorkbenchState, WorkbenchActions & domain view-model interfaces
│   │   ├── workbench-store.ts            # Vanilla Zustand store factory (Auth/GitHub, Composer, Session, HITL Diff slices)
│   │   └── workbench-store-provider.tsx  # SSR-safe Next.js App Router Provider, useWorkbenchStore & useWorkbenchStoreApi hooks
│   └── lib/
│       ├── utils.ts                      # cn() Tailwind class merging helper (clsx + tailwind-merge)
│       ├── workbench/                    # Pure domain constants & helpers (commands.ts, errors.ts)
│       ├── chat/
│       │   └── types.ts                  # Shared CloudForgeUIMessage, metadata, typed data-* parts & tool arg summary
│       ├── unified-agent/
│       │   └── graph.ts                  # Single StateGraph (router, chat, planner/solver/synthesizer, code flow)
│       ├── code-agent/
│       │   ├── tools.ts                  # 7 LangChain sandbox tools (list/search/read/edit/write/run/diff)
│       │   ├── github.ts                 # Repo URL parsing, shallow clone, token-safe push & PR creation
│       │   └── ui-stream.ts              # LangGraph stream -> AI SDK UIMessageStream bridge, DB task updates, secret redaction
│       ├── sandbox/
│       │   ├── types.ts                  # SandboxProvider/SandboxSession interfaces, resolveRepoPath, truncateOutput, redactSecrets
│       │   ├── e2b-provider.ts           # E2B Firecracker provider (DEFAULT_REPO_DIR = /home/user/repo)
│       │   └── registry.ts               # Global session cache, idle TTL cleanup, Serverless reconnect & kill
│       ├── db/
│       │   ├── pool.ts                   # Singleton pg.Pool (DATABASE_URL, PgBouncer-friendly)
│       │   ├── schema.ts                 # Drizzle PostgreSQL schema (5 tables, single source of truth)
│       │   ├── drizzle.ts                # Synchronous singleton Drizzle ORM instance sharing pg.Pool
│       │   ├── checkpointer.ts           # Singleton LangGraph PostgresSaver (or MemorySaver fallback)
│       │   └── index.ts                  # Repository helpers for users/sessions/oauthStates/installations/agentTasks
│       ├── github-app/
│       │   └── client.ts                 # RS256 App JWT, OAuth exchange/refresh, repo-scoped Installation Token, webhook verify
│       ├── auth/
│       │   ├── crypto.ts                 # AES-256-GCM encryptSecret/decryptSecret (v1:iv:tag:ct)
│       │   └── session.ts                # HttpOnly cookie session lookup & transparent OAuth token refresh
│       └── llm/
│           └── deepseek.ts               # ChatOpenAI factory & chunk/reasoning text extractors
```

---

## Core Architecture & Business Details

### 1. Unified LangGraph State Machine (`src/lib/unified-agent/graph.ts`)

```text
                  ┌──("chat")──► chat ──────────────────────────────────────────► END
                  │
START ──► router ─┼──("plan")──► planner ──► solver ◄─(loop)─► synthesizer ────► END
                  │
                  └──("code")──► ensure_workspace ──► code_agent ◄──► code_tools
                                                           │
                                                           ▼
                                                      collect_diff
                                                           │
                                                           ▼
                                                  publish_approval (interrupt)
                                                   ╱       │        ╲
                                          (approve_pr)  (revise)  (finish)
                                              │            │         │
                                         publish_pr ───────┼────► cleanup ──► END
                                                           └──► code_agent (same sandbox, +8 steps)
```

- **Mode Routing**:
  - Supports explicit slash commands in UI (`/auto`, `/code`, `/chat`, `/plan` and Chinese aliases) or auto-routing via `inferAutoMode(input, hasRepoUrl)`.
  - **Important**: `inferAutoMode` is called both in `POST /api/agent/stream` (to pre-validate `repoUrl`, check `E2B_API_KEY`, mint GitHub token, and upsert `agent_tasks`) and inside `routerNode`. Keep both paths aligned when modifying routing logic.
- **Cross-Mode Context Hygiene**:
  - `chat` and `planner` MUST pass `state.messages` through `buildConversationalHistory()` (strips `ToolMessage` and empty tool-call `AIMessage`, keeps last 24 messages) so switching from `code` back to `chat`/`plan` never violates OpenAI/DeepSeek tool-call message sequencing.
  - `synthesizer` appends its final plan as an `AIMessage` into shared `messages` so a follow-up `code` turn inherits it automatically.
- **Code Agent Loop & HITL**:
  - `DEFAULT_MAX_CODE_STEPS = 12`; each `revise` resume increases `maxSteps` by `+8`.
  - Same `thread_id` + same `sandboxRepoUrl` probes existing sandbox with `pwd` and reuses it across turns/Serverless instances via `getOrConnectSandboxSession(threadId, sandboxId)`.
  - `collect_diff` calls `git add -N .` before `git diff --no-color` so newly created untracked files appear in the Unified Diff.
  - `publish_approval` calls `interrupt<PublishInterruptPayload, PublishResumePayload>(...)` and resumes via `POST /api/agent/resume` using `new Command({ resume })`.

### 2. Sandbox Tools (`src/lib/code-agent/tools.ts`)

7 tools bound to `code_agent`:
- `list_files` (max depth 1–6, prunes `node_modules/.git/.next/dist/__pycache__/.venv`, capped at 300 files)
- `search_code` (`rg` with `grep -rn` fallback, capped at 60 lines)
- `read_file` (1-indexed line numbers, default 250 lines)
- `edit_file` (requires exact, unique `oldText` match)
- `write_file` (create or full overwrite)
- `run_command` (non-interactive bash, 5–120s timeout; non-zero exit codes return structured `{ exitCode, stdout, stderr }` rather than throwing)
- `git_diff` (self-check `git status --porcelain` + unified diff)

All tool outputs are truncated to `MAX_TOOL_OUTPUT_CHARS = 12_000` (60% head / 40% tail).

### 3. AI SDK UI Message Stream Protocol (`src/lib/code-agent/ui-stream.ts` <-> `src/app/page.tsx`)

`createUnifiedAgentUiStreamResponse` consumes LangGraph `streamMode: ["custom", "messages", "updates"]` inside `createUIMessageStream<CloudForgeUIMessage>` and returns `createUIMessageStreamResponse` (`x-vercel-ai-ui-message-stream: v1`):
- **Standard assistant parts**: `reasoning-start`/`delta`/`end` and `text-start`/`delta`/`end` (from `chat` and `code_agent` nodes, cleanly closed before tool calls/status/PR cards so interleaving preserves exact order).
- **Dynamic sandbox tool parts**: `tool-input-available` + `tool-output-available` / `tool-output-error` (`dynamic: true`), directly consumed by AI Elements `<Tool>`.
- **Persistent typed `data-*` parts**: `data-status` (non-`coding` phases), `data-plan` (reconciled in-place via fixed `id`, server-coalesced at ~40ms for token deltas and flushed immediately on phase/step transitions), `data-pr`.
- **Transient typed `data-*` parts** (`transient: true`, delivered to `useChat({ onData })` without persisting into `message.parts`): `data-meta`, `data-mode`, `data-status` (`coding` phase), `data-sandbox`, `data-diff`, `data-interrupt`.
- **Message metadata**: `start` / `message-metadata` / `finish` deliver `{ model, threadId, resolvedMode, usage }`.

On the client (`src/app/page.tsx`), a single `useChat<CloudForgeUIMessage>({ transport, throttle: 50, onData, onFinish, onError })` instance manages streaming, throttling, abort (`stop()`), and both `/api/agent/stream` and `/api/agent/resume` turns via `DefaultChatTransport.prepareSendMessagesRequest`.

### 4. Database Schema & Migrations (`src/lib/db/`)

Tables (all timestamps are `bigint` epoch ms):
- `users`: GitHub profile + AES-256-GCM encrypted OAuth `access_token_enc` / `refresh_token_enc`
- `sessions`: opaque session IDs (`code_agent_session` cookie, 7-day TTL)
- `oauth_states`: one-time CSRF state tokens (10-min TTL)
- `github_installations`: synced GitHub App installations per user
- `agent_tasks`: task history (`id` = `thread_id`, `repo_full_name`, `base_branch`, `work_branch`, `sandbox_id`, `status`, `pr_url`, `pr_number`)
- LangGraph checkpoint tables: auto-created by `PostgresSaver.setup()`

> **DB Migration Workflow**: `src/lib/db/schema.ts` + `./drizzle/` are the **single source of truth** for business tables (no runtime auto-DDL). Whenever you change `src/lib/db/schema.ts`, run `bun run db:generate` and apply with `bun run db:migrate` (or `bun run db:push` during local prototyping).

Database connection uses `DATABASE_URL` exclusively. When unset, LangGraph falls back to `MemorySaver`, and DB helpers no-op / return empty results so local chat/plan debugging still works.

### 5. GitHub Auth & Security Invariants

Token resolution for `code` mode (`POST /api/agent/stream` and `approve_pr` in `POST /api/agent/resume`):
1. **GitHub App Installation Access Token** (`mintRepoScopedTokenForUser`): 1-hour TTL, scoped to a single repo with `contents: write` & `pull_requests: write`. **Verifies the repo's `installation_id` belongs to the signed-in user's installations** to prevent cross-tenant privilege escalation.
2. **Public read-only**: when unauthenticated or the repo is not authorized for the GitHub App (can clone & diff public repos, cannot push/create PR).

**Non-negotiable security invariants — never break these:**
- **No secret persistence**: Never store GitHub Installation Tokens in PostgreSQL, LangGraph state (`UnifiedAgentState`), or `.git/config`. Pass ephemeral tokens only via `config.configurable.githubToken`.
- **Clean git remote**: After `git clone`, always reset `origin` to the unauthenticated `repo.cloneUrl`. Push via ephemeral authenticated URL without writing to `.git/config`.
- **Secret redaction**: Pass all error messages and streamed outputs that could touch git/sandbox/env secrets through `redactSecrets()`.
- **Sandbox path & shell safety**: Always resolve user/LLM paths through `resolveRepoPath(repoDir, relativePath)` to block `../` traversal outside `/home/user/repo`. Always quote dynamic shell arguments with `shellQuote()` (exported from `src/lib/sandbox/types.ts`).
- **Encrypted OAuth tokens & Webhook auth**: Always require `APP_ENCRYPTION_SECRET` for AES-256-GCM `encryptSecret()` / `decryptSecret()`, and always require `GITHUB_APP_WEBHOOK_SECRET` with constant-time `verifyGitHubWebhookSignature()` on `POST /api/github/webhook`.

---

## Known Quirks & Caveats

- `src/app/page.tsx` is a slim Server Component entry rendering `src/components/workbench/workbench-shell.tsx`, which composes modular workbench containers (`src/components/workbench/`) and hooks (`src/hooks/`). Keep reusable UI widgets store-agnostic (props-driven) and restrict Zustand subscriptions to minimal feature slices.
- Global singletons are attached to `globalThis` (`__neonPgPool`, `__drizzleDb`, `__langgraphCheckpointerPromise`, `__codeAgentProvider`, `__codeAgentSessions`) to survive Next.js HMR and reuse connections across Vercel warm invocations. Preserve this pattern when adding stateful server singletons.
- `GET /api/agent/tasks` returns tasks across all users when unauthenticated (`userId = null`), and `DELETE /api/agent/stream` does not currently enforce task ownership — keep this in mind when working on multi-tenant auth or task endpoints.
