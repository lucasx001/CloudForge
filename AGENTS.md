# AGENTS.md

This file provides guidance for AI coding agents working in the **CloudForge** repository.

## Project Overview

**CloudForge** is a web-based Cloud Coding Agent (similar to OpenAI Codex Cloud) built with **Next.js (App Router) + LangGraph + Trigger.dev + E2B Firecracker Sandboxes + Neon PostgreSQL + Drizzle ORM + DeepSeek**.

Within a single persistent conversation (`thread_id`) bound to one GitHub repository, users can switch between two workflows that share unified context:

1. **Agent mode (`agent`, default)** — Multi-turn technical Q&A, repo exploration, and real cloud coding. The agent decides on its own whether to just answer, only read code, make a minimal edit, or run a full multi-step implementation with `update_plan` + sandbox tools. When files are mutated it pauses on a LangGraph `interrupt()` for Human-in-the-Loop Unified Diff review, then either pushes a branch / opens a PR, iterates in the same sandbox, or finishes and destroys the sandbox.
2. **Plan mode (`/plan`, `plan`)** — Strict read-only exploration (`list_files` / `search_code` / `read_file`) plus `ask_user_question` clarification, converging on a full Chinese Markdown `implement.md` plan (`submit_plan`). The plan is reviewed via `interrupt()`; approving it switches the same turn to `agent` mode so the code is implemented immediately from that plan.

A third cross-cutting interaction, **active clarification** (`ask_user_question`), can suspend either mode with A/B/C style multiple-choice questions and resume with the user's selections.

> **Runtime note (critical):** Agent turns do **not** execute inside Next.js route handlers anymore. The Vercel routes only authenticate, validate and **dispatch a Trigger.dev background task** (`cloudforge-agent-turn`, 30 min max duration), which runs LangGraph in the worker and pipes the AI SDK UI Message Stream into a **Trigger.dev Realtime Stream**. The browser subscribes to that stream directly with a scoped public access token. See [Request Lifecycle](#1-request-lifecycle-vercel-dispatch--triggerdev-worker--realtime-stream).

---

## Tech Stack & Key Conventions

- **Monorepo Layout**: Bun workspaces (`apps/*`, `packages/*`, `configs/*`):
  - `apps/web` (`@cloudforge/web`) — Next.js 16 App Router app, API routes, Trigger.dev worker (**Vercel Root Directory: `apps/web`**).
  - `packages/db` (`@cloudforge/db`) — Neon PostgreSQL pool, Drizzle ORM schema (`src/schema.ts`) & migrations (`drizzle/`), repository queries, and LangGraph `PostgresSaver` checkpointer (`./schema`, `./pool`, `./drizzle`, `./checkpointer`).
  - `packages/llm` (`@cloudforge/llm`) — Provider registry, DeepSeek adapter & DSML recovery/streaming filter, message utilities, and client-safe model catalog (`./catalog`, `./types`, `./message-utils`, `./registry`, `./providers/deepseek`, `./providers/deepseek/dsml`). Client components must only import `@cloudforge/llm/catalog`.
  - `packages/sandbox` (`@cloudforge/sandbox`) — Pluggable `SandboxProvider` / `SandboxSession` abstraction, E2B Firecracker provider, registry, and redaction/path helpers (`./types`, `./e2b-provider`, `./registry`).
  - `packages/repo-context` (`@cloudforge/repo-context`) — Reusable repository instruction (`CLAUDE.md`, `AGENTS.md`, `.claude/rules`) & Skills (`.agents`/`.claude`/`.codex`/`.cursor`) discovery, progressive loader, and prompt formatter. Main entry is 100% client-safe (zero `node:*` imports); Node-only helpers live under `@cloudforge/repo-context/node`.
  - `configs/ts` (`@cloudforge/ts-config`) — Shared TypeScript base configs.
- **Runtime / Package Manager**: Bun (`bun.lock`, `type: "module"`), TypeScript (`strict: true`, path alias `@/*` -> `./src/*` inside `apps/web`).
- **Web Framework**: Next.js 16 (App Router) + React 19.
  - API routes export `runtime = "nodejs"` and `dynamic = "force-dynamic"`.
  - `/api/agent/stream`, `/api/agent/resume` and `/api/agent/tasks` are **fast JSON dispatch/meta endpoints** (no `maxDuration`). `POST /api/agent/sessions` is the only long route (`maxDuration = 300`) because it eagerly creates the E2B sandbox and clones the repo while streaming NDJSON progress.
  - **Styling & AI UI**: **Tailwind CSS v4** (`postcss.config.mjs` with `@tailwindcss/postcss`, dark theme CSS tokens + Streamdown `@source` scans in `src/app/globals.css`) + **shadcn/ui** (`components.json`, New York style, `src/components/ui/`, `src/lib/utils.ts` `cn()`, `lucide-react`, `radix-ui`) + **shadcn/ui AI Elements** (`src/components/ai-elements/`: `conversation`, `message`, `reasoning`, `tool`, `plan`, `suggestion`, `shimmer`, `code-block`, `prompt-input`). Prefer AI Elements for any AI conversation / agentic UI and avoid raw inline styles.
- **Agent Orchestration**: `@langchain/langgraph` (`StateGraph`, `StateSchema`, `MessagesValue`, `interrupt`, `Command`) + `@langchain/langgraph-checkpoint-postgres` (`PostgresSaver`, gracefully falling back to `MemorySaver` when `DATABASE_URL` is unset).
- **Durable Execution / Streaming**: **Trigger.dev v4** (`task()`, `streams.define()`, `streams.pipe()`, `tasks.trigger()`, `runs.retrieve/cancel`, `auth.createPublicToken`). `trigger.config.ts` requires `TRIGGER_PROJECT_REF` (except during cloud indexing) and pins `maxDuration: 1800`, `retries.maxAttempts: 1` (never blind-retry LLM + sandbox write workloads).
- **Frontend–Backend Streaming**: **Vercel AI SDK v7** (`createUIMessageStream` in the worker, `@ai-sdk/react` `useChat`) with a custom `ChatTransport` (`src/lib/workbench/trigger-chat-transport.ts`) instead of `DefaultChatTransport`. The shared typed protocol lives in `src/lib/chat/types.ts` (`CloudForgeUIMessage`, `CloudForgeUIMessageChunk`, `CloudForgeDataParts`, `AGENT_UI_STREAM_KEY`).
- **Client State Management**: **Zustand v5** (`zustand/vanilla` `createStore` + React Context `<WorkbenchStoreProvider>` mounted in `src/app/layout.tsx`) for SSR-safe Next.js App Router state management (`src/stores/`). Prefer Zustand selectors (`useWorkbenchStore` + `useShallow`) and actions (`useWorkbenchStoreApi().getState()`) instead of scattering local `useState` across application components.
- **LLM**: DeepSeek via `@cloudforge/llm` (`@langchain/openai` `ChatOpenAI` with `useResponsesApi: false`, default model `deepseek-flash`, base URL `https://api.deepseek.com`). A custom completions subclass re-attaches `reasoning_content` across tool-call turns, and `packages/llm/src/providers/deepseek/dsml.ts` recovers/strips leaked DSML tool-call markup (both in one-shot parsing and in the streaming filter).
- **Cloud Sandbox**: `e2b` (`Sandbox.create` / `Sandbox.connect`) behind the pluggable `SandboxProvider` / `SandboxSession` abstraction (`@cloudforge/sandbox`; app-specific env snapshots & diff restore remain in `apps/web/src/lib/sandbox/`). Default VM timeout 30 min (`E2B_SANDBOX_TIMEOUT_MS`, clamped 5–60 min), keep-alive throttled to one renewal per 2 min, in-process idle cleanup at `timeout - 2 min`.
- **Database**: Neon PostgreSQL via `@cloudforge/db` (`pg.Pool`, PgBouncer-friendly: `max: 5`, `idleTimeoutMillis: 20_000`) shared by both Drizzle ORM (`drizzle-orm/node-postgres`) and LangGraph `PostgresSaver`.
- **Validation**: `zod` v4 (tool argument schemas live in `src/lib/code-agent/tools.ts`).
- **Markdown & Diff Rendering**: AI Elements `MessageResponse` / `ReasoningContent` powered by `streamdown` (`@streamdown/code`, `@streamdown/cjk`, `@streamdown/math`, `@streamdown/mermaid`, Shiki highlighting); diffs render through `src/components/workbench/pierre-diff-list.tsx` + `src/components/DiffViewer.tsx` backed by lazy-loaded `@pierre/diffs`.
- **UI Copy Language**: User-facing strings, prompts, and status messages are in Simplified Chinese (中文).

---

## Development Commands

```bash
bun install                        # Install workspace dependencies
bun run dev                        # Next.js dev server (:3000) + `trigger dev` in parallel (apps/web)
bun run dev:web                    # Only the Next.js dev server
bun run trigger:dev                # Only the Trigger.dev worker in dev mode
bun run build                      # Production build (apps/web)
bun run start                      # Start production server on port 3000
bun run typecheck                  # TypeScript check for all 5 workspaces (repo-context, db, llm, sandbox, web)
bun test                           # Run unit tests (packages/repo-context, packages/llm, packages/sandbox)
bun test packages/repo-context     # Explicitly run repo-context unit tests
bun run db:generate                # Generate Drizzle SQL migrations into packages/db/drizzle
bun run db:migrate                 # Apply Drizzle SQL migrations from packages/db to Neon PostgreSQL
bun run db:push                    # Push Drizzle schema directly from packages/db to Neon PostgreSQL
bun run db:studio                  # Open Drizzle Studio (packages/db)
bun run trigger:deploy             # Deploy Trigger.dev tasks (CI passes --env prod ...)
bun run e2b:build-template         # Build a 4GB+ E2B template (ripgrep/node tooling); needs E2B_API_KEY
```

`bun scripts/reset-db.ts` (wrapped by the manual **Reset Neon Database** GitHub workflow) drops CloudForge tables + LangGraph checkpoint tables; it requires `CONFIRM_DB_RESET=RESET_NEON_DB`.

> **Verification**: `bun test` covers `packages/repo-context`, `packages/llm`, and `packages/sandbox` unit tests; there is no ESLint or web E2E suite configured. Always run `bun run typecheck` after changes, `bun test` when touching shared packages, and `bun run build` when touching routes, pages, components, `trigger.config.ts`, or worker code.

CI (`.github/workflows/`):
- `deploy-main.yml` (on push to `main`): `bun run db:migrate` against `secrets.DATABASE_URL`, then `bun run trigger:deploy -- --env prod --external-id $GITHUB_SHA` using `secrets.TRIGGER_ACCESS_TOKEN` + `vars/secrets.TRIGGER_PROJECT_REF`.
- `build-e2b-template.yml`: manual E2B template build.
- `reset-neon-db.yml`: manual destructive DB reset (typed confirmation + optional re-migrate).

---

## Repository Structure

```text
.
├── package.json                           # Monorepo root workspaces & aggregated scripts
├── configs/
│   └── ts/                                # @cloudforge/ts-config shared tsconfig presets
├── packages/
│   ├── db/                                # @cloudforge/db (Drizzle schema, migrations, pool, checkpointer, queries)
│   │   ├── drizzle/                       #   Drizzle Kit generated SQL migrations & metadata
│   │   ├── drizzle.config.ts              #   Drizzle Kit config (schema: ./src/schema.ts)
│   │   └── src/                           #   index, schema, pool, drizzle, checkpointer
│   ├── llm/                               # @cloudforge/llm (catalog, registry, DeepSeek provider, DSML filter, tests)
│   │   └── src/                           #   catalog (client-safe), types, message-utils, registry, providers/deepseek/
│   ├── sandbox/                           # @cloudforge/sandbox (SandboxProvider/Session, E2B provider, registry, tests)
│   │   └── src/                           #   index, types, e2b-provider, registry
│   └── repo-context/                      # @cloudforge/repo-context (client-safe entry + ./node adapter + unit tests)
│       └── src/
│           ├── types.ts                   #   RepoContextIndex, RepoContextSummary, RepoSkillMeta, adapter contracts
│           ├── prompt-formatter.ts        #   XML reminder wrapping, subagent briefs, buildRepoContextSummary()
│           └── ...                        #   Discovery, @import expansion, path-scoped rules & skill loader
├── scripts/
│   ├── build-e2b-template.ts              # E2B custom template builder (CPU / 4GB memory, ripgrep, ...)
│   └── reset-db.ts                        # Destructive DB reset (CONFIRM_DB_RESET=RESET_NEON_DB)
└── apps/
    └── web/                               # @cloudforge/web (Vercel Root Directory)
        ├── components.json                # shadcn/ui configuration (New York style, dark theme)
        ├── next.config.ts                 # Next.js config
        ├── postcss.config.mjs             # PostCSS config (@tailwindcss/postcss)
        ├── trigger.config.ts              # Trigger.dev project config (project ref, runtime, dirs, retries)
        └── src/                           # App Router, Trigger worker, components, hooks, Zustand stores, libs
```

Key directories inside `apps/web/src/`:

```text
src/
├── app/
│   ├── layout.tsx                         # Root layout (lang="zh-CN", dark class, Tooltip + Zustand providers)
│   ├── globals.css                        # Tailwind v4 + shadcn/ui dark tokens & Streamdown @source scans
│   ├── page.tsx                           # Slim Server Component entry rendering <WorkbenchShell />
│   └── api/
│       ├── agent/
│       │   ├── stream/route.ts            # POST: dispatch agent turn Run; DELETE: cancel Run + destroy sandbox
│       │   ├── resume/route.ts            # POST: dispatch resume Run (7 HITL actions)
│       │   ├── tasks/route.ts             # GET: recent agent_tasks for the signed-in user
│       │   └── sessions/
│       │       ├── route.ts               # GET list / POST create session (NDJSON: creates sandbox + clones repo)
│       │       └── [id]/route.ts          # GET session snapshot (messages/diff/interrupt/activeRun/repoContext) / DELETE
│       ├── auth/github/{login,callback}   # GitHub OAuth flow + CSRF oauth_states
│       ├── auth/{me,logout}               # Session diagnostics & logout
│       └── github/{repos,repos/branches,webhook}
├── trigger/
│   ├── agent-turn.ts                      # `cloudforge-agent-turn` task: mints ephemeral token, runs graph, pipes stream
│   └── streams.ts                         # `streams.define()` for the shared UI message stream
├── components/
│   ├── ai-elements/                       # shadcn/ui AI Elements
│   ├── ui/                                # shadcn/ui primitives
│   ├── workbench/                         # Modular workbench shell, session workspace card (repo rules/skills), diff panel
│   ├── TimelineRow.tsx                    # Memoized timeline row renderer
│   └── DiffViewer.tsx                     # Store-agnostic diff viewer
├── hooks/
│   ├── use-auth-bootstrap.ts              # Once-per-load OAuth callback notice & session bootstrap
│   └── use-workbench-chat.ts              # Multi-session Chat pool + TriggerChatTransport + QueryCache sync
├── stores/
│   ├── types.ts                           # WorkbenchState/Actions (incl. repoContextByThread)
│   ├── workbench-store.ts                 # Vanilla Zustand store
│   └── workbench-store-provider.tsx       # SSR-safe provider + useWorkbenchStore / useWorkbenchStoreApi
└── lib/
    ├── chat/{types,hydrate}.ts            # CloudForgeUIMessage (`data-repo-context` etc.) & checkpoint hydration
    ├── server/{session-cache,cached-queries,workbench-data}.ts  # Cached checkpoint hydration incl. RepoContextSummary
    ├── unified-agent/graph.ts             # Single StateGraph (12 nodes incl. run_subagents) + repoContext state
    ├── code-agent/{tools,github,ui-stream}.ts
    ├── trigger/server.ts
    ├── shared/session-types.ts            # Neutral DTO types shared between server and Zustand store
    ├── sandbox/{env-snapshot,restore}.ts  # App-specific env snapshots & diff restore (core lives in @cloudforge/sandbox)
    ├── github-app/client.ts
    └── auth/{crypto,session,user-token}.ts
```

---

## Core Architecture & Business Details

### 1. Request Lifecycle (Vercel dispatch → Trigger.dev worker → Realtime Stream)

```text
Browser (useChat + TriggerChatTransport)
  │  POST /api/agent/stream | /api/agent/resume   (plain JSON, < 500 ms)
  ▼
Next.js route (Vercel)
  │  • auth via `getAuthenticatedUser()` (owner check on agent_tasks)
  │  • assertTriggerConfigured() + DeepSeek/E2B key presence
  │  • mintRepoScopedTokenForUser() — authorization pre-check ONLY
  │  • reject with 409 if agent_tasks.active_run_id is still an active Run
  │  • upsert agent_tasks + setAgentTaskActiveRun({ runId, baseMsgCount, userPrompt })
  ▼
tasks.trigger("cloudforge-agent-turn", payload, { concurrencyKey: threadId })
  │  returns { runId, publicAccessToken (2 h), apiUrl } → JSON back to the browser
  ▼
Trigger.dev worker (src/trigger/agent-turn.ts)
  │  • re-mints the repo-scoped token in worker memory (never in payload)
  │  • builds graph input `{ turnInput, slashCommand, repoUrl, baseBranch }` or `new Command({ resume })`
  │  • createUnifiedAgentUiStream() → agentUiStream.pipe(...) (Realtime Streams v2)
  ▼
Browser: ApiClient(apiUrl, token).fetchStream(runId)
  • replays from index 0, survives refresh/tab switch via useChat().resumeStream()
  • idle reconnect at 540 s idle timeout (≤4 attempts), 700 ms drain grace after terminal state
  • subscribeToRun() fallback surfaces worker crash / external cancel / timeout as `error` chunks
```

**Where the truth lives:**
- `agent_tasks` = session list + run bookkeeping (`active_run_id`, `active_run_base_msg_count`, `active_run_user_prompt`, `status`, `pr_url`).
- LangGraph checkpoints (`PostgresSaver`) = canonical message history, plan doc, diff, interrupt state, `sandboxId`.
- `GET /api/agent/sessions/[id]` merges both: hydrates `messages` from the checkpoint, truncates them to `active_run_base_msg_count` (+ the pending user prompt) while a Run is live, re-issues a scoped public token for reconnection, and self-heals stale `active_run_id`s.

### 2. Unified LangGraph State Machine (`src/lib/unified-agent/graph.ts`)

```text
START ──► prepare_turn ──► ensure_workspace ──► agent ◄──────────────┐
                                                 │                   │
          ┌──────────────────────────────────────┼───────────────┐   │
          │ tool_calls & stepCount<maxSteps       │ mutatedInTurn │   │
          ▼                                      ▼               │   │
        tools ──(pendingQuestion)──► ask_user ──► ensure_workspace│   │
          │                                                    │   │
          ├──(plan submitted)──► plan_review ──(approve/revise)─┼───┘
          │                          └──(cancel_plan)──► END    │
          └──(agent)───────────────────────────────────────────┘   │
                                                                   │
        collect_diff ──(has diff)──► publish_approval ──(revise)───┘
              │                            ├──(approve_pr)──► publish_pr ──► cleanup ──► END
              └──(no diff)──► END          └──(finish)────────────────────► cleanup ──► END

plan mode (no submit yet): agent ──► finalize_plan ──(doc ready)──► plan_review
                                        └──(not ready)──► agent
```

Node responsibilities (11 nodes, single graph, single `thread_id`):

| Node | Responsibility |
| :--- | :--- |
| `prepare_turn` | Resets per-turn state (`stepCount`, `toolCallCount`, `maxSteps`, `mutatedInTurn`, plan fields), emits `turn_mode`, appends the `HumanMessage` (`/plan <input>` in plan mode). |
| `ensure_workspace` | Reuses the live sandbox (with `pwd` probe + keep-alive) or **recreates it and replays the saved Unified Diff** via `git apply` when E2B released it; injects a one-time top-level file tree as context. |
| `agent` | Single LLM call with mode-specific system prompt + workspace info + step-budget nudges; recovers DSML-encoded tool calls. |
| `tools` | Executes the whole tool batch; special-cases `ask_user_question` (queued → `ask_user`), `update_plan`, `submit_plan`; a batch of parallel sandbox calls consumes exactly **1** step. |
| `ask_user` | `interrupt({ kind: "clarification" })`, then answers all queued `ask_user_question` call IDs and extends `maxSteps`. |
| `finalize_plan` | Guarantees an `implement.md` in plan mode: nudge once, accept a complete Markdown reply, otherwise make one dedicated synthesis call and persist it into `messages` (`additional_kwargs.cloudforge_plan_doc`). |
| `plan_review` | `interrupt({ kind: "plan_review" })`; `approve_plan` flips to `agent` mode in the same Run, `revise_plan` loops with feedback, `cancel_plan` ends. |
| `collect_diff` | `getChangedFiles()` + `getGitDiff()` (`git add -N` first so new files appear), emits `diff_ready`. |
| `publish_approval` | `interrupt({ kind: "publish_pr" })` with diff + changed files + `hasGithubToken`. |
| `publish_pr` | Re-ensures a live sandbox (fails loudly if the diff could not be restored), pushes `codex/<shortId>` with the ephemeral token, opens the PR, emits `pr_created`. |
| `cleanup` | `destroySandboxSession()`, clears `sandboxId`/`sandboxRepoUrl`. |

**Mode & budget rules:**
- `SlashCommand = "plan"`; `AgentTurnMode = "agent" | "plan"`. There is **no separate chat/planner/solver node set** — one `agent` node covers Q&A, exploration and coding, guided by `AGENT_SYSTEM_PROMPT`.
- Step budgets count **agent rounds**, not tool calls: `DEFAULT_MAX_CODE_STEPS = 500`, `DEFAULT_MAX_PLAN_STEPS = 500`, `DEFAULT_RESUME_EXTRA_STEPS = 500`; override via `AGENT_MAX_CODE_STEPS` / `AGENT_MAX_PLAN_STEPS` (clamped 10–2000 / 8–2000). `resolveGraphRecursionLimit()` = `max(1100, maxSteps * 2 + 100)` — always pass it to `graph.stream()`.
- `sanitizeAgentMessages()` removes orphan `tool_calls` / unmatched `tool_call_id`s and strips DSML leftovers before every LLM call; `buildToolFreeHistory()` flattens history when tools are not bound (final turns / plan synthesis) so DeepSeek message validation never breaks.

### 3. Tools (`apps/web/src/lib/code-agent/tools.ts`)

`createAgentTools()` always returns all **12 tools in fixed order** so prompt KV cache prefixes remain byte-identical across mode switches; actual permissions are enforced by `getModeToolGuardError()` / `getSubagentRoleModeGuardError()`.

| Tool | Modes | Notes |
| :--- | :--- | :--- |
| `list_files` | both | depth 1–6 (default 4), prunes `node_modules/.git/.next/dist/__pycache__/.venv`, ≤300 entries |
| `search_code` | both | `rg` with `grep -rn` fallback, ≤60 matching lines, 20 s timeout |
| `read_file` | both | 1-indexed line numbers, default 250 lines |
| `edit_file` | agent | requires an exact, unique `oldText` |
| `write_file` | agent | create or full overwrite |
| `run_command` | agent | non-interactive bash, 5–120 s timeout; non-zero exit returns `{ exitCode, stdout, stderr }` instead of throwing |
| `git_diff` | agent | `git status --porcelain` + unified diff self-check |
| `update_plan` | agent | live checklist card (`data-plan`, reconciled in place) |
| `submit_plan` | plan | full `implement.md` (`title`/`summary`/`content`, ≥120 chars) → triggers `plan_review` |
| `ask_user_question` | both | 1–4 questions × 2–5 options (A/B/C…), optional `allowMultiple`, custom text |
| `delegate_subagent` | both | spawn isolated subagents (`explore`/`reviewer` in `/plan`; all roles in `agent`, maxDepth = 1) |
| `load_skill` | both | One of 12 tools in fixed order; read-only across `/plan`, `agent`, and **all subagent roles**. Loads Level-2 `SKILL.md` or Level-3 `reference` files from discovered repo skills |

**Repository Context & Skills (`@cloudforge/repo-context`)**:
- Discovers root/nested `CLAUDE.md` / `AGENTS.md` (with `@import` expansion), `.claude/rules` (path-scoped globs), and Skills under `.agents/`, `.claude/`, `.codex/`, `.cursor/`.
- Compact `RepoContextIndex` is persisted in LangGraph state (`repoContext`, `loadedSkillNames`, `injectedInstructionPaths`), converted via `buildRepoContextSummary()` into client-safe `RepoContextSummary`.
- Streamed transiently as `data-repo-context`, hydrated on session load via `cached-queries.ts` → `workbench-data.ts` → `repoContextByThread` (Zustand), and rendered in `SessionWorkspaceCard` with click-to-insert `$<skill-name>` chips.

All sandbox outputs are truncated to `MAX_TOOL_OUTPUT_CHARS = 12_000` (60% head / 40% tail); Unified Diffs to `MAX_GIT_DIFF_CHARS = 400_000` (truncated on file boundaries so patches stay valid).

### 4. Human-in-the-Loop Interrupts

| Interrupt `kind` | Resume actions (`POST /api/agent/resume`) | DB status |
| :--- | :--- | :--- |
| `clarification` | `answer_clarification` (`answers[]`, `note?`) | `awaiting_clarification` |
| `plan_review` | `approve_plan` / `revise_plan` (feedback) / `cancel_plan` | `awaiting_plan_review` |
| `publish_pr` | `approve_pr` (`prTitle?`, `prBody?`) / `revise` (feedback) / `finish` | `awaiting_approval` |

- `normalizeInterruptPayload()` also accepts legacy checkpoints without `kind` (treated as `publish_pr`).
- `revise`, `approve_plan`, `revise_plan`, `answer_clarification` dispatch **LLM-bearing** Runs (DeepSeek key required); `approve_pr`, `finish`, `cancel_plan` do not.
- Every resume re-validates session ownership and rejects with 409 while another Run is active.

### 5. AI SDK UI Message Stream Parts (`src/lib/code-agent/ui-stream.ts` ⇄ `src/lib/workbench/trigger-chat-transport.ts`)

`createUnifiedAgentUiStream()` consumes LangGraph `streamMode: ["custom", "messages", "updates"]` and yields `UIMessageChunk`s:

- **Text / reasoning**: `text-start|delta|end`, `reasoning-start|delta|end`; any tool call, card or status flushes the open block first so ordering is exact. Both streams pass through `createDsmlStreamFilter()`.
- **Sandbox tools**: `tool-input-available` + `tool-output-available` / `tool-output-error` with `dynamic: true` (rendered by AI Elements `<Tool>`); output payload is `{ text, durationMs, step }`.
- **Persistent `data-*` parts** (persisted into `message.parts`): `data-status` for non-`coding` phases, `data-plan` (stable `id`, updated in place), `data-plan-doc` (stable `id`, `implement.md`), `data-clarification`, `data-pr`.
- **Transient `data-*` parts** (`transient: true`, only via `useChat({ onData })`): `data-meta`, `data-turn-mode`, `data-status` for `thinking|planning|coding|collecting_diff`, `data-sandbox`, `data-diff`, `data-interrupt`.
- **Metadata**: `start` / `message-metadata` / `finish` carry `{ model, threadId, turnMode?, usage? }`.
- **Side effects to keep in sync**: `data-sandbox`/`data-pr` update `agent_tasks`; an interrupt calls `clearAgentTaskActiveRun(status = awaiting_*)`; normal completion sets `ready`, `completed` or `pr_created`; abort sets `stopped`; failures set `failed` and re-throw so `agent-turn.ts` marks the Run failed.
- `createUnifiedAgentUiStreamResponse()` is a **legacy server-route helper that is no longer imported anywhere** — do not wire it back into routes; dispatch a Trigger.dev Run instead.

### 6. Session Creation & Sandbox Lifecycle

- `POST /api/agent/sessions` (`application/x-ndjson`) creates the `agent_tasks` row (`status: initializing`), allocates the sandbox, shallow-clones the repo onto `codex/<shortId>`, writes `repoUrl/baseBranch/workBranch/sandboxId/sandboxRepoUrl` into graph state via `updateState`, then emits `ready`. It aborts and destroys the sandbox if the client disconnects or the row disappears.
- `agent_tasks.status` machine: `initializing → cloning → ready → running → awaiting_clarification | awaiting_plan_review | awaiting_approval → pr_created | completed | stopped | failed`.
- Sandbox reuse across turns **and across Serverless instances**: `getOrConnectSandboxSession(threadId, sandboxId)` → in-memory map first, otherwise `provider.connect(persistedSandboxId)`. `evictSandboxSession()` only drops the local handle.
- E2B may release the VM after 30 min idle; `ensureLiveSandbox()` then recreates it, re-clones, and replays `state.diff` (`git apply --whitespace=nowarn`). If the replay fails, `publish_pr` refuses to open a PR instead of silently pushing an empty branch.
- `DELETE /api/agent/stream?threadId=` cancels the Run, destroys the sandbox and marks the session `stopped`; `DELETE /api/agent/sessions/[id]` additionally deletes the row and calls `checkpointer.deleteThread()`.

### 7. Database Schema & Migrations (`packages/db/`)

Tables (all timestamps are `bigint` epoch ms):
- `users`: GitHub profile + AES-256-GCM encrypted OAuth `access_token_enc` / `refresh_token_enc`, `token_expires_at`
- `sessions`: opaque session IDs (`code_agent_session` cookie, 7-day TTL)
- `oauth_states`: one-time CSRF state tokens (10-min TTL)
- `github_installations`: synced GitHub App installations per user
- `agent_tasks`: session/run history (`id` = `thread_id`, `repo_full_name`, `base_branch`, `work_branch`, `sandbox_id`, `status`, `active_run_id`, `active_run_base_msg_count`, `active_run_user_prompt`, `task_prompt`, `pr_url`, `pr_number`)
- LangGraph checkpoint tables: auto-created by `PostgresSaver.setup()`

> **DB Migration Workflow**: `packages/db/src/schema.ts` + `packages/db/drizzle/` are the **single source of truth** for business tables (no runtime auto-DDL). Whenever you change `packages/db/src/schema.ts`, run `bun run db:generate` and apply with `bun run db:migrate` (or `bun run db:push` while prototyping). Root scripts route `bun run db:*` to `packages/db`.

`DATABASE_URL` is the only DB config. When it is unset, LangGraph falls back to `MemorySaver` and DB helpers no-op / return empty lists so local UI debugging still works (Trigger.dev itself still requires `TRIGGER_SECRET_KEY`).

### 8. GitHub Auth & Security Invariants

Token resolution:
1. **GitHub App Installation Access Token** (`mintRepoScopedTokenForUser`): 1-hour TTL, single repo, `contents: write` + `pull_requests: write`. It verifies the repo's `installation_id` belongs to the signed-in user's installations to block cross-tenant escalation.
2. **Public read-only**: unauthenticated access or an unauthorized repo — clone/diff public repos, no push/PR.

**Non-negotiable security invariants — never break these:**
- **No secret persistence / no secret transit**: never store Installation Tokens in PostgreSQL, LangGraph state, `.git/config`, or **Trigger.dev payloads**; the worker mints its own token in memory and passes it only via `config.configurable.githubToken`.
- **Clean git remote**: after `git clone`, always reset `origin` to the unauthenticated `repo.cloneUrl`; push via an ephemeral authenticated URL.
- **Secret redaction**: route every error message and streamed output that can touch git/sandbox/env secrets through `redactSecrets()` (worker stream seeds it with the GitHub token, `E2B_API_KEY`, `DEEPSEEK_API_KEY`, `GITHUB_APP_CLIENT_SECRET`, `TRIGGER_SECRET_KEY`).
- **Sandbox path & shell safety**: resolve LLM/user paths through `resolveRepoPath(repoDir, relativePath)` (blocks `../` escapes from `/home/user/repo`) and quote dynamic shell args with `shellQuote()` from `src/lib/sandbox/types.ts`.
- **Encrypted OAuth tokens & webhook auth**: `APP_ENCRYPTION_SECRET` is mandatory for AES-256-GCM `encryptSecret()` / `decryptSecret()`; `GITHUB_APP_WEBHOOK_SECRET` is mandatory with constant-time `verifyGitHubWebhookSignature()` on `POST /api/github/webhook`. Never add fallback secrets or dev bypasses.
- **Run dispatch safety**: `assertTriggerConfigured()` before every dispatch; never put prompts/tokens into Run tags beyond `thread:<id>` / `user:<id>`.

### 9. Environment Variables

Required everywhere the code runs (split between Vercel and Trigger.dev worker environments):
`DEEPSEEK_API_KEY`, `E2B_API_KEY`, `DATABASE_URL`, `APP_URL`, `APP_ENCRYPTION_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`.

Trigger.dev: `TRIGGER_SECRET_KEY` (Vercel side, `tr_prod_*` / `tr_dev_*`), `TRIGGER_PROJECT_REF` (config + CI); optional `TRIGGER_API_URL` / `NEXT_PUBLIC_TRIGGER_API_URL`, `GITHUB_APP_WEBHOOK_SECRET`.

Optional tuning: `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL`, `AGENT_MAX_CODE_STEPS`, `AGENT_MAX_PLAN_STEPS`, `E2B_TEMPLATE`, `E2B_SANDBOX_TIMEOUT_MS` (5–60 min, default 30 min), `E2B_TEMPLATE_NAME/CPU/MEMORY_MB` (template build script only).

> The worker environment must mirror the Vercel env (DB, DeepSeek, E2B, GitHub App, `APP_ENCRYPTION_SECRET`) — a missing value surfaces as a failed Run, not a failed page load.

---

## Known Quirks & Caveats

- `src/app/page.tsx` is a slim Server Component rendering `src/components/workbench/workbench-shell.tsx`; keep reusable widgets store-agnostic (props-driven) and Zustand subscriptions minimal (`useShallow`).
- Global singletons live on `globalThis` (`__neonPgPool`, `__drizzleDb`, `__langgraphCheckpointerPromise`, `__codeAgentProvider`, `__codeAgentSessions`) to survive Next.js HMR; preserve this pattern for stateful server singletons.
- Two places must stay aligned when touching routing/session state: the Next.js dispatch route (+ `agent_tasks` bookkeeping) and the worker task (`src/trigger/agent-turn.ts`). Anything that changes `AgentTurnTaskPayload` requires redeploying Trigger.dev tasks (`bun run trigger:deploy`).
- `agentUiStream` id (`AGENT_UI_STREAM_KEY = "cloudforge-agent-ui"`) is shared by worker and browser; changing it breaks replay of in-flight Runs.
- Trigger.dev stream idle timeout is 540 s in the transport — don't lower it below typical E2B `run_command`/build gaps, and keep `TERMINAL_DRAIN_GRACE_MS` so trailing chunks are not dropped.
- `hydrateCheckpointMessages()` must keep reconstructing tool rows, `implement.md` cards (`cloudforge_plan_doc`) and clarification records, otherwise refreshing a session shows a degraded timeline.
- Session-scoped endpoints now enforce ownership (`sessions/[id]`, `stream` DELETE, `resume`); `GET /api/agent/tasks` and `GET /api/agent/sessions` return `[]` when unauthenticated. Keep this behavior when adding multi-tenant features.
- Local development needs **both** Next.js and the Trigger.dev worker (`bun run dev` does both); running only `dev:web` makes every dispatch fail with a missing/mismatched task version.
