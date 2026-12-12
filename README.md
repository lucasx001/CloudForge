# ⚒️ CloudForge

**CloudForge** 是一个轻量级网页端 **云端 Coding Agent**（类 OpenAI Codex Cloud），基于 **Next.js 16 (App Router + Cache Components) + LangGraph + Trigger.dev + E2B Firecracker 云端沙箱 + Neon PostgreSQL + Drizzle ORM + DeepSeek** 构建。

在一个绑定单个 GitHub 仓库的会话中，你可以让它**只回答问题**、**只读排查代码**、**做最小改动**，或**按计划完成多文件重构**——它会自己在 E2B 云沙箱里拉取仓库、检索与编辑源码、运行命令验证，随后暂停在 Unified Diff 审阅点，等你**一键推送分支创建 PR**、**继续在同一沙箱迭代**或**结束并销毁沙箱**。所有长任务都跑在 **Trigger.dev 后台 Worker**（单轮上限 30 分钟），彻底绕开 Serverless 超时；首屏与路由切换由 **React Server Components + Next.js `"use cache"` + TanStack Query + 多会话 `Chat` 实例池** 四层协同，做到登录态与历史会话零闪烁、会话秒切、后台流式进度切回即可见。

---

## 核心特性

- **统一单图 Agent（共享上下文）**：问答、仓库调研、方案规划、云端改代码全部收敛到同一个 `StateGraph` 与同一个 `thread_id`，多轮对话天然继承前文记忆。没有割裂的 chat / plan / code 三套链路。
- **`/plan` 只读规划模式**：输入 `/plan <需求>` 后进入严格只读模式，Agent 只用 `list_files` / `search_code` / `read_file` 调研，并生成结构化的中文 `implement.md`（背景目标、代码现状、实施方案、改动清单、验证计划、风险）。你确认后可在**同一轮**里直接切入编码实施。
- **主动澄清（A/B/C 选择）**：Agent 遇到需求歧义、缺失边界条件或多条可行技术路线时，会调用 `ask_user_question` 主动暂停并给出候选选项，你选完即无缝续跑。
- **隔离云端沙箱执行（E2B Firecracker MicroVM）**：可插拔 `SandboxProvider` 抽象层驱动云端微虚拟机，内置 7 个安全编码工具（`list_files`、`search_code`、`read_file`、`edit_file`、`write_file`、`run_command`、`git_diff`），支持同会话沙箱复用、路径穿越防护、命令超时与输出截断。沙箱被 E2B 超时释放后可**自动重建并回放已保存的 Unified Diff**。
- **Human-in-the-Loop 三种审阅**：`clarification`（回答问题）、`plan_review`（确认/修改/暂不实施规划）、`publish_pr`（创建 PR / 继续修改 / 结束），全部通过 LangGraph `interrupt()` + `Command({ resume })` 实现，共 7 种 resume action。
- **Server Action 派发 + Trigger.dev 后台长任务 + 实时流**：前端通过 **Server Action**（而非 route handler）派发任务，鉴权/校验/并发保护在服务端完成，LangGraph 在 Worker 中执行，`UIMessageChunk` 直接写入 Trigger.dev Realtime Streams v2，浏览器用 Scoped Public Token 直连订阅，支持断线重连、刷新续订阅与「停止生成」取消 Run。
- **RSC 首屏注水 + 四层缓存秒切**：`(workbench)/layout.tsx` 在服务端并行预取登录态与会话列表直出完整侧边栏；已稳定会话的 LangGraph Checkpoint 走 Next.js 16 `"use cache"`（按 `task.updated_at` 自动穿透）；客户端再叠 TanStack Query（`staleTime` / `gcTime`）与 Client Router Cache（`staleTimes`），配合 `partialPrefetching` 与悬停预取实现多会话秒切。
- **多会话并发流式（`Chat` 实例池）**：`use-workbench-chat` 维护最多 12 个 `Chat` 实例，切走再切回正在后台输出的会话可 **0ms 呈现逐字进度**，无需重连或重放；派发动作不随会话切换中断，仅断开本地流订阅。
- **完整 GitHub App OAuth 与最小权限安全**：GitHub 一键登录、授权仓库与分支选择、AES-256-GCM 加密存储用户 Token、Webhook 卸载同步，以及按需签发的**单仓库 1 小时过期 Installation Access Token**（绝不落盘、不入库、不进任务 payload、全程脱敏）。
- **Serverless 级持久化（Neon + Drizzle ORM + PostgresSaver）**：业务数据（用户/会话/安装/任务）通过 Drizzle ORM 持久化到 Neon PostgreSQL；LangGraph 消息历史与中断检查点由 `@langchain/langgraph-checkpoint-postgres` 跨实例持久化，刷新或换实例都能恢复会话与 Diff 审阅态。
- **PR 全生命周期守护**：会话关联 PR 后，发送消息前与读取会话详情时都会实时核验 GitHub PR 状态——已合并（`merged`）禁止继续修改，已关闭（`closed`）需先 Reopen 并重新分配沙箱，避免对已终态的会话继续写入。
- **AI SDK UI Message Stream 流式前端**：`text` / `reasoning` / `dynamic-tool` / `data-*` 结构化卡片（实时计划清单、`implement.md`、澄清卡片、Diff、PR），AI Elements + Streamdown（GFM、代码高亮、Mermaid、数学公式）与 `@pierre/diffs` 彩色 Unified/Split Diff 审阅器。

---

## 系统架构

### 一轮请求的生命周期

```text
浏览器（useWorkbenchChat：Chat 实例池 + TriggerChatTransport）
  │  Server Action  dispatchAgentTurnAction | dispatchAgentResumeAction   ← 服务端校验，秒级返回
  │  （/api/agent/stream、/api/agent/resume、/api/agent/runs/[runId]/cancel 保留同构 HTTP 入口）
  ▼
Server Action（src/actions/agent.ts）
  │  zod 入参校验 → 鉴权 → 会话归属 → 配置检查 → 仓库授权预检（只发 Token 不落 payload）
  │  PR 终态预检（merged → 409 / closed → 需 Reopen）→ 并发保护（active_run_id 仍在跑 → 409）
  │  写入 agent_tasks（active_run_id / active_run_base_msg_count / user_prompt / status）
  │  updateTag(conversation:<threadId>) 主动失效服务端缓存
  ▼
Trigger.dev 任务派发（concurrencyKey = threadId）
  │  返回 { runId, publicAccessToken, apiUrl }
  ▼
Trigger.dev Worker（cloudforge-agent-turn，上限 30 分钟）
  │  在 Worker 内存即时签发 GitHub Installation Token → 运行 LangGraph
  │  createUnifiedAgentUiStream() → agentUiStream.pipe(...)（Realtime Streams v2）
  ▼
浏览器直连订阅 Trigger.dev 实时流
     · 从 index 0 重放；刷新 / 切会话由 useChat().resumeStream() 自动续订
     · subscribeToRun() 兜底冷启动失败 / 外部取消 / 超时终态
```

> **为什么要绕一层 Worker**：LLM 多轮 + 沙箱编译动辄十几分钟，Vercel 函数必然超时。因此「计算」搬到 Trigger.dev，「连接」交给 Realtime Streams，Next.js 侧只做鉴权、校验与派发。

### 首屏与路由数据流（RSC + 缓存分层）

```text
GET / 或 /conversations/[threadId]
  ▼
(workbench)/layout.tsx（RSC，async）
  │  getWorkbenchBootstrapData()
  │   ├─ React cache() 去重认证查询（layout / page / generateMetadata 共享）
  │   ├─ getCachedUserInstallations()      → Next `"use cache"` + cacheTag("user-installations:<userId>")
  │   └─ listRecentAgentTasks()             → 实时查 Neon，不阻塞在 GitHub REST API
  │  <Suspense> + 骨架屏 fallback，直出真实侧边栏/登录态
  ▼
<WorkbenchStoreProvider initialAuthState initialSessions>
  │  每个客户端树独立创建 Zustand store，首屏注水零闪烁
  ▼
/conversations/[threadId] → <ConversationRouteView />（client）
  │  TanStack Query：fetchConversationDetail() → GET /api/agent/sessions/[id]
  │    · 已稳定会话（无 active_run_id 且非 running/initializing/cloning）走 getCachedHydratedCheckpoint()
  │      = Next `"use cache"`，键含 (threadId, task.updated_at, task.status)，Worker 更新也会自动穿透
  │    · 活跃/运行中会话直读最新 Checkpoint，并与 inspectTriggerRun() 并行，消除串行瀑布
  │    · ?fresh=1 强制绕过服务端缓存
  ▼
多会话 Chat 实例池（最多 12 个）：后台仍在流式输出的会话切回即见最新逐字进度
```

**缓存分层与失效策略**

| 层 | 载体 | 命中效果 | 失效方式 |
| :--- | :--- | :--- | :--- |
| 单次请求内去重 | React `cache()`（`workbench-data.ts`） | 一次请求只查一次会话/任务 | 请求结束自动释放 |
| 服务端数据缓存 | Next.js 16 `"use cache"` + `cacheTag` | 复用已反序列化的 Checkpoint 与消息列表 | `updateTag()`（Server Action）/ `revalidateTag()`（Route Handler），或 `task.updated_at` 变化自动穿透 |
| 客户端请求缓存 | TanStack Query（`staleTime: 30s`、`gcTime: 15min`） | 悬停预取 / 秒切不重复请求 | 不随窗口聚焦刷新；流式快照同步用 `setQueryData` 原地覆盖缓存 |
| 路由缓存 | `staleTimes`（dynamic 30s / static 180s） | 后退/前进即时渲染 | 路由 prefetch + `partialPrefetching` |

### LangGraph 单图状态机

单图、单 `thread_id`、**10 个节点**：

```text
START
 └─► prepare_turn ─► ensure_workspace ─► agent ⇄ tools       # 工具批次循环：一批并行调用只占 1 步预算
                                          │
                                          ├─ 工具批次中产生 ask_user_question
                                          │     └─► ask_user（interrupt: clarification）──► ensure_workspace
                                          │
                                          ├─ plan 模式且未提交 ─► finalize_plan ─┬─ 文档就绪 ─► plan_review
                                          │                                      └─ 不完整  ─► agent
                                          │
                                          ├─ plan 模式且已提交 ─► plan_review ─┬─ approve_plan ─► ensure_workspace（同轮转编码）
                                          │                                    ├─ revise_plan  ─► plan_review
                                          │                                    └─ cancel_plan  ─► END
                                          │
                                          ├─ 本轮有改动 ─► collect_diff ─┬─ 无 Diff ─► END
                                          │                              └─ 有 Diff ─► publish_approval
                                          │                                             ├─ approve_pr ─► publish_pr ─► END（沙箱保留）
                                          │                                             ├─ revise     ─► ensure_workspace
                                          │                                             └─ finish     ─► END
                                          │
                                          └─ 无工具且无改动 ─► END
```

| 节点 | 职责 |
| :--- | :--- |
| `prepare_turn` | 重置本轮状态（`stepCount`、`toolCallCount`、`maxSteps`、`mutatedInTurn`、plan 字段），发出 `turn_mode`，追加 `HumanMessage`（plan 模式下为 `/plan <input>`）。 |
| `ensure_workspace` | 复用活着的沙箱（`pwd` 探活 + keep-alive）；E2B 已释放时**重建沙箱并 `git apply` 回放已保存的 Unified Diff**；首次进入时注入一次顶层文件树作为上下文。 |
| `agent` | 单次 LLM 调用（按模式选 system prompt + 工作区信息 + 预算提醒），并修复 DeepSeek 泄漏的 DSML 工具调用标记。 |
| `tools` | 执行整批工具调用；`ask_user_question` 入队后转 `ask_user`，`update_plan` / `submit_plan` 触发结构化卡片与路由；一批并行沙箱调用只消耗 **1** 步预算。 |
| `ask_user` | `interrupt({ kind: "clarification" })`，恢复后回填所有排队问题的 tool 结果并追加预算。 |
| `finalize_plan` | 保证 plan 模式产出 `implement.md`：先 nudge 一次，接受完整 Markdown 回复，否则单独发起一次汇总调用并写入 `messages.additional_kwargs.cloudforge_plan_doc`。 |
| `plan_review` | `interrupt({ kind: "plan_review" })`；`approve_plan` 在同一 Run 内切到 `agent` 模式，`revise_plan` 带反馈回炉，`cancel_plan` 结束。 |
| `collect_diff` | 先 `git add -N`（让新文件出现在 diff 中）再 `getChangedFiles()` + `getGitDiff()`，发出 `diff_ready`。 |
| `publish_approval` | `interrupt({ kind: "publish_pr" })`，携带 diff、变更文件与 `hasGithubToken`。 |
| `publish_pr` | 再次确保沙箱存活（Diff 无法回放时明确失败），用临时 Token 推送 `codex/<shortId>` 并创建/更新 PR，发出 `pr_created`。 |

**模式与预算规则**

- `SlashCommand = "plan"`；`AgentTurnMode = "agent" | "plan"`。**没有独立的 chat / planner / solver 节点集**——一个 `agent` 节点覆盖问答、探索与编码。
- 步数预算按**思考-工具批次**计轮：`DEFAULT_MAX_CODE_STEPS = 500`、`DEFAULT_MAX_PLAN_STEPS = 500`、`DEFAULT_RESUME_EXTRA_STEPS = 500`，可用 `AGENT_MAX_CODE_STEPS` / `AGENT_MAX_PLAN_STEPS` 覆盖；`resolveGraphRecursionLimit()` = `max(1100, maxSteps * 2 + 100)`，必须传给 `graph.stream()`。
- `sanitizeAgentMessages()` 清理孤儿 `tool_calls` / 悬空 `tool_call_id` 与 DSML 残留；`buildToolFreeHistory()` 在无工具绑定场景（收尾/规划汇总）拍平历史，避免 DeepSeek 消息校验报错。
- **没有 `cleanup` 节点**：`publish_pr` 后沙箱默认保留以便继续迭代 PR；销毁由「删除会话」「PR merged/closed 实时同步」「新建会话失败回滚」「registry 空闲清理」四条路径负责。

### 工具集（`src/lib/code-agent/tools.ts`）

| 模式 | 工具 |
| :--- | :--- |
| `plan`（严格只读） | `list_files` · `search_code` · `read_file` · `ask_user_question` · `submit_plan` |
| `agent` | 上述只读工具 + `edit_file` · `write_file` · `run_command` · `git_diff` · `update_plan` · `ask_user_question` |

参数 schema 全部使用 zod v4。`ask_user_question` / `update_plan` / `submit_plan` 是**非执行型工具**：真实语义由 `tools` 节点识别并路由，`ui-stream.ts` 再把它们渲染成澄清卡片、实时计划清单与 `implement.md` 卡片。

### 沙箱抽象（`src/lib/sandbox/`）

- `SandboxProvider`（`create` / `connect`）与 `SandboxSession`（`exec` / `readFile` / `writeFile` / `listFiles` / `getChangedFiles` / `getGitDiff` / `keepAlive` / `kill`）构成可插拔接口，当前实现为 E2B。
- `registry.ts` 按 `threadId` 维护进程内会话缓存：优先复用 → 失效则 `connect(sandboxId)` → 再失败才重建；keep-alive 节流为 2 分钟一次，本地空闲清理在 `timeout - 2min`。
- 安全与稳定性工具集中在 `types.ts`：`resolveRepoPath()`（防 `../` 穿越）、`truncateOutput()`（12k 字符，头 60% / 尾 40%）、`truncateUnifiedDiffByFile()`（按 `diff --git` 边界截断到 400KB，不破坏 patch 结构）、`redactSecrets()`（Token 全链路脱敏）。

### 持久化：双轨设计（`src/lib/db/`）

| 轨道 | 内容 | 载体 |
| :--- | :--- | :--- |
| **业务数据** | `users`（加密 OAuth token）、`sessions`（登录态）、`oauth_states`、`github_installations`、`agent_tasks`（`active_run_id` / `pr_url` / `status` / `sandbox_id` …） | Drizzle ORM 5 张表（`drizzle/` 迁移） |
| **Agent 状态** | 消息历史、`planDoc`、`diff`、interrupt 挂起态、`sandboxId` | LangGraph `PostgresSaver` checkpoint |

两者共用一个 `pg.Pool`（`max: 5`、`idleTimeoutMillis: 20s`，PgBouncer 友好）。`loadSessionDetailSnapshot()` 负责**把两轨合并**：查 `agent_tasks` 做权限校验并拿到权威版本号 → 稳定会话走缓存版 Checkpoint、运行中会话直读 → 与 `inspectTriggerRun()` 并行 → 若存在活跃 Run 则按 `active_run_base_msg_count` 截断消息并重新签发 scoped public token 供重连 → 自愈过期 `active_run_id`。

---

## 技术栈

| 层级 | 选型 |
| :--- | :--- |
| **前端与全栈框架** | Next.js 16 App Router（`cacheComponents` + `partialPrefetching` + `staleTimes`）· React 19 · TypeScript · Bun |
| **服务端数据获取** | React Server Components · Server Actions（`"use server"`）· `"use cache"` + `cacheTag` / `updateTag` · React `cache()` |
| **客户端数据与状态** | TanStack Query v5 · Zustand v5（SSR 安全 Provider + 首屏注水） |
| **Agent 编排引擎** | LangGraph (`StateGraph` / `interrupt` / `Command`) · DeepSeek (`deepseek-flash`) |
| **后台长任务与实时流** | Trigger.dev v4 (`task()` · Realtime Streams v2 · Public Access Token) |
| **流式协议与 UI** | Vercel AI SDK v7 (`UIMessageChunk` · `Chat` 实例池) · AI Elements · Streamdown · `@pierre/diffs` |
| **云端代码执行沙箱** | E2B (`e2b` Firecracker MicroVM) · 抽象 `SandboxProvider` |
| **数据库与 ORM** | Neon PostgreSQL · Drizzle ORM (`drizzle-orm` / `drizzle-kit`) · `PostgresSaver` |
| **代码托管与鉴权** | GitHub App OAuth · RS256 JWT · 单仓库短期 Installation Token · AES-256-GCM |

---

## 快速开始

### 1. 安装依赖

```bash
bun install
cp .env.example .env.local
```

### 2. 配置环境变量（`.env.local` / Vercel / Trigger.dev 三处保持一致）

```env
# 1. DeepSeek API（默认 deepseek-flash）
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash
# 可选：单轮 Agent 轮次上限（按「思考-工具批次」计轮）
# AGENT_MAX_CODE_STEPS=500
# AGENT_MAX_PLAN_STEPS=500

# 2. E2B 云端沙箱（https://e2b.dev/dashboard 免费注册送 $100 额度）
E2B_API_KEY=e2b_your_api_key
# 可选：自定义 4GB 内存模板（默认 base 仅 512MB，跑 tsc / build 易 OOM）
# 先执行 `bun run e2b:build-template`，再在 Vercel 与 Trigger.dev 同步配置
# E2B_TEMPLATE=cloudforge-sandbox
# 可选：沙箱存活时长（默认 30 分钟，范围 5~60 分钟）
# E2B_SANDBOX_TIMEOUT_MS=1800000

# 3. Neon PostgreSQL（推荐 Pooled 连接串，Vercel Marketplace 可一键关联）
DATABASE_URL=postgresql://neondb_owner:password@ep-xxx-pooler.region.aws.neon.tech/neondb?sslmode=require

# 4. GitHub App OAuth（https://github.com/settings/apps/new）
APP_URL=http://localhost:3000
APP_ENCRYPTION_SECRET=replace-with-a-long-random-secret
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=your-github-app-slug
GITHUB_APP_CLIENT_ID=Iv23li...
GITHUB_APP_CLIENT_SECRET=your_client_secret
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
# 可选：GITHUB_APP_WEBHOOK_SECRET=your_webhook_secret

# 5. Trigger.dev 后台长任务（https://cloud.trigger.dev）
TRIGGER_PROJECT_REF=proj_xxxxxxxxxxxx
TRIGGER_SECRET_KEY=tr_dev_xxxxxxxxxxxx
# 可选：NEXT_PUBLIC_TRIGGER_API_URL=https://api.trigger.dev
```

**GitHub App 回调与权限配置：**
- **Callback URL**：`https://<your-domain>/api/auth/github/callback`（本地开发填 `http://localhost:3000/api/auth/github/callback`）
- **Setup URL**：同 Callback URL，勾选 *Redirect on update* 与 *Request user authorization (OAuth) during installation*
- **Webhook URL**：`https://<your-domain>/api/github/webhook`（可选，监听 `Installation` 事件）
- **Repository permissions**：`Contents` (**Read and write**)、`Pull requests` (**Read and write**)、`Metadata` (**Read-only**)

### 3. 初始化数据库

```bash
bun run db:migrate   # 应用 drizzle/ 下的 SQL 迁移（业务表）
# 或本地快速原型：bun run db:push
```

LangGraph 检查点表会在首次运行时由 `PostgresSaver.setup()` 自动幂等创建。

### 4. 启动开发服务

```bash
bun run dev          # 同时启动 Next.js (:3000) 与 Trigger.dev Worker（trigger dev）
```

打开 [http://localhost:3000](http://localhost:3000)，用 GitHub 登录 → 新建会话选择仓库与基线分支 → 开始对话。

> 本项目的 Agent 运行在 Trigger.dev Worker 中，因此**本地必须同时启动 Worker**。只跑 `bun run dev:web` 会导致派发任务后拿不到流式输出与执行结果。

---

## 目录结构

```text
src/
├── app/
│   ├── layout.tsx                                      # 根布局：字体 + QueryProvider + TooltipProvider
│   ├── globals.css                                     # Tailwind v4 深色 token + Streamdown @source 扫描
│   ├── (workbench)/                                    # 工作台路由组（共享 RSC 数据装载与外壳）
│   │   ├── layout.tsx                                  # RSC：预取 authState/sessions → 注水 Zustand + <WorkbenchShell />
│   │   ├── page.tsx                                    # 首页（与当前 Chat 实例共享同一时间线）
│   │   ├── error.tsx
│   │   └── conversations/[threadId]/
│   │       ├── page.tsx                                # 会话页（TanStack Query + Chat 实例池）
│   │       ├── loading.tsx
│   │       └── not-found.tsx
│   └── api/
│       ├── agent/sessions/route.ts                     # GET 会话列表 / POST 新建会话（NDJSON 建沙箱+克隆，maxDuration=300）
│       ├── agent/sessions/[id]/route.ts                # GET 会话快照（?fresh=1 绕缓存）/ DELETE 取消 Run + 销毁沙箱 + 删 thread
│       ├── agent/sessions/[id]/reopen-pr/              # POST 重开已关闭 PR 并重新分配沙箱
│       ├── agent/stream/route.ts                       # HTTP 兼容入口：派发新一轮（UI 主链路走 Server Action）
│       ├── agent/resume/route.ts                       # HTTP 兼容入口：恢复 HITL 中断（7 种 action）
│       ├── agent/runs/[runId]/cancel/                  # HTTP 兼容入口：取消 Run
│       ├── auth/github/{login,callback}/               # GitHub App OAuth 登录与回调
│       ├── auth/{me,logout}/                           # 当前登录态与登出
│       └── github/{repos,repos/branches,webhook}/      # 已授权仓库 / 分支列表 / Webhook 同步
├── actions/                                            # "use server" Server Actions（UI 主链路）
│   ├── agent.ts                                        # dispatchAgentTurnAction / dispatchAgentResumeAction / cancelAgentRunAction
│   ├── sessions.ts                                     # 会话列表 / 详情 / 删除 / Reopen PR
│   ├── auth.ts                                         # 登录态引导 / 登出
│   └── github.ts                                       # 授权仓库与分支
├── trigger/
│   ├── agent-turn.ts                                   # cloudforge-agent-turn：签发临时 Token + 运行 LangGraph + 写入实时流
│   └── streams.ts                                      # 前后端共享的 Realtime Stream 定义
├── components/
│   ├── providers/query-provider.tsx                    # TanStack QueryClient（SSR 安全单例）
│   ├── ai-elements/                                    # AI Elements（conversation/message/reasoning/tool/plan/code-block/...）
│   ├── ui/                                             # shadcn/ui 基础组件
│   ├── workbench/                                      # 外壳、侧栏、路由视图、时间线、Diff 审阅、HITL 卡片（27 个）
│   │   ├── workbench-shell.tsx                         # 工作台整体布局
│   │   ├── workbench-chat-context.tsx                  # useWorkbenchChat 结果的 Context 分发
│   │   ├── home-route-view.tsx                         # `/` 视图
│   │   ├── conversation-route-view.tsx                 # `/conversations/[threadId]` 视图
│   │   ├── conversation-timeline.tsx                   # 时间线（含 TimelineRow 懒加载预取）
│   │   ├── {clarification,plan-review,publish-review}-card.tsx  # 三种 HITL 卡片
│   │   └── {prompt-composer,review-diff-panel,pierre-diff-list,new-session-dialog,...}.tsx
│   ├── DiffViewer.tsx                                  # Unified / Split 彩色 Diff 查看器（@pierre/diffs）
│   └── TimelineRow.tsx                                 # 单条消息/工具调用行（懒加载分块）
├── hooks/
│   ├── use-workbench-chat.ts                           # useChat + Chat 实例池 + TriggerChatTransport 的完整编排
│   └── use-auth-bootstrap.ts                           # 登录态与 OAuth 回调提示
├── stores/
│   ├── workbench-store.ts                              # Zustand store 工厂（Auth / Sessions / Composer / HITL 状态与动作）
│   ├── workbench-store-provider.tsx                    # SSR 安全 Provider（每请求独立 store + 首屏注水）
│   └── types.ts                                        # WorkbenchState / WorkbenchActions / SessionItem 等
└── lib/
    ├── server/                                         # 仅服务端（server-only）
    │   ├── workbench-data.ts                           # RSC 数据装载：bootstrap、会话快照合并、认证去重
    │   ├── cached-queries.ts                           # Next `"use cache"`：Checkpoint 水合、用户安装列表
    │   └── session-cache.ts                            # cacheTag 命名与 SessionDetailSnapshot 类型
    ├── unified-agent/graph.ts                          # 单图状态机（10 节点）+ 三种 interrupt 协议 + 双模式 prompt
    ├── code-agent/
    │   ├── tools.ts                                    # 沙箱 7 工具 + ask_user_question / update_plan / submit_plan
    │   ├── github.ts                                   # 仓库解析、浅克隆、Token 安全推送与 PR 创建、PR 状态查询/重开
    │   ├── pr-lifecycle.ts                             # PR merged/closed 终态收敛与沙箱销毁
    │   └── ui-stream.ts                                # LangGraph 流 → AI SDK UIMessageChunk + DB 状态联动
    ├── trigger/server.ts                               # Run 派发 / 巡检 / 取消、Public Token、消息数探测
    ├── sandbox/{types,e2b-provider,registry}.ts        # 可插拔沙箱抽象、E2B 实现、会话缓存与跨实例重连
    ├── db/{pool,schema,drizzle,checkpointer,index}.ts  # Neon + Drizzle + PostgresSaver + 仓储层
    ├── github-app/client.ts                            # RS256 JWT、OAuth 换 token、Installation Token、Webhook 验签
    ├── auth/{crypto,session,user-token}.ts             # AES-256-GCM 加密、HttpOnly 会话、Token 刷新
    ├── chat/{types,hydrate}.ts                         # 前后端共享流协议、Checkpoint → UIMessage 水合
    ├── llm/{deepseek,dsml}.ts                          # DeepSeek 模型封装与 DSML 工具调用泄漏修复
    ├── workbench/                                      # 前端纯逻辑：Transport、路由查询、命令解析、状态映射、错误文案
    └── utils.ts                                        # cn()
```

---

## Human-in-the-Loop 交互一览

| 中断类型 | 触发时机 | Resume action |
| :--- | :--- | :--- |
| `clarification` | Agent 需要你拍板（A/B/C 选项，可多选 + 补充说明） | `answer_clarification` |
| `plan_review` | `/plan` 模式生成 `implement.md` 后 | `approve_plan`（确认并实施）/ `revise_plan`（带反馈继续规划）/ `cancel_plan`（暂不实施） |
| `publish_pr` | 代码改动就绪并生成 Unified Diff 后 | `approve_pr`（可改标题与描述）/ `revise`（同沙箱继续修改）/ `finish`（结束） |

---

## 常用脚本

- `bun run dev` — 并行启动 Next.js 开发服务器（3000 端口）与 Trigger.dev Worker
- `bun run dev:web` / `bun run trigger:dev` — 单独启动前端 / Worker
- `bun run build` — 生产构建（`cacheComponents` 校验在此阶段生效）
- `bun run start` — 启动生产服务
- `bun run typecheck` — TypeScript 静态类型检查（当前唯一的自动化校验手段）
- `bun run db:generate` — 根据 Drizzle Schema 生成 SQL 迁移文件
- `bun run db:migrate` — 应用 `drizzle/` 迁移
- `bun run db:push` — 将 Drizzle Schema 直接同步至 Neon PostgreSQL
- `bun run db:studio` — 启动 Drizzle Studio
- `bun run trigger:deploy` — 部署 Trigger.dev 任务（CI 以 `--env prod` 执行）
- `bun run e2b:build-template` — 构建 4GB 内存的高配 E2B 模板（需 `E2B_API_KEY`）

---

## 部署

1. **Vercel**：导入仓库并配置上述全部环境变量（含 `TRIGGER_SECRET_KEY`）。
2. **Trigger.dev Cloud**：创建项目后在 Dashboard 环境变量中同步 `DATABASE_URL`、`DEEPSEEK_*`、`E2B_API_KEY`、`APP_ENCRYPTION_SECRET`、`GITHUB_APP_*` 等 Worker 侧配置。
3. **GitHub Actions**（`.github/workflows/`）：
   - `deploy-main.yml`：推送 `main` 时先 `bun run db:migrate`（`secrets.DATABASE_URL`），再 `bun run trigger:deploy --env prod`（`secrets.TRIGGER_ACCESS_TOKEN`、`TRIGGER_PROJECT_REF`）。
   - `build-e2b-template.yml`：手动构建高配沙箱模板。
   - `reset-neon-db.yml`：手动清库（需输入 `RESET_NEON_DB` 确认），可选自动重新迁移。

---

## 注意事项

- 目前**没有自动化测试与 ESLint**，改动后请至少执行 `bun run typecheck`，涉及路由/RSC/缓存边界/UI/Worker 时执行 `bun run build`。
- **缓存失效是本项目最容易踩坑的地方**：`getCachedHydratedCheckpoint()` 以 `(threadId, task.updated_at, task.status)` 参与缓存键，Worker 落库后会自动穿透；但若你在 Server Action 中直接改了对话相关数据，请配套 `updateTag(conversationCacheTag(threadId))`；Route Handler 中请用 `revalidateTag(...)`。`"use cache"` 函数内严禁访问 `cookies()` / `headers()` 或传入敏感数据。
- GitHub Installation Token 绝不落库、不进 LangGraph 状态、不写入 `.git/config`、不进入 Trigger.dev payload，全部在 Worker 内存即时签发并全程脱敏。
- 修改 `src/trigger/agent-turn.ts`、`src/lib/unified-agent/graph.ts` 等 Worker 侧代码后需要重新部署 Trigger.dev 任务，否则线上仍在跑旧版本。
- 新增节点或 interrupt 时，请同步更新：对应的 `routeAfter*`、`AgentInterruptPayload` / `AgentResumePayload`、`src/actions/agent.ts` 的 zod allow-list（以及 `src/app/api/agent/resume/route.ts` 的 `VALID_ACTIONS`）、`agent-turn.ts` 的 resume 白名单、以及 `components/workbench/*-card.tsx`。
- 未配置 `DATABASE_URL` 时 LangGraph 会降级为 `MemorySaver`，但 Trigger.dev 仍要求 `TRIGGER_SECRET_KEY`；服务端会直接返回配置错误并在前端展示配置引导。
