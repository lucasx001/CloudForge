# ⚒️ CloudForge

**CloudForge** 是一个轻量级网页端 **云端 Coding Agent**（类 OpenAI Codex Cloud），基于 **Next.js + LangGraph + Trigger.dev + E2B Firecracker 云端沙箱 + Neon PostgreSQL + Drizzle ORM + DeepSeek** 构建。

在一个绑定单个 GitHub 仓库的会话中，你可以让它**只回答问题**、**只读排查代码**、**做最小改动**，或**按计划完成多文件重构**——它会自己在 E2B 云沙箱里拉取仓库、检索与编辑源码、运行命令验证，随后暂停在 Unified Diff 审阅点，等你**一键推送分支创建 PR**、**继续在同一沙箱迭代**或**结束并销毁沙箱**。所有长任务都跑在 **Trigger.dev 后台 Worker**（单轮上限 30 分钟），彻底绕开 Serverless 超时，且支持刷新页面后自动重连实时流。

---

## 核心特性

- **统一单图 Agent（共享上下文）**：问答、仓库调研、方案规划、云端改代码全部收敛到同一个 `StateGraph` 与同一个 `thread_id`，多轮对话天然继承前文记忆。没有割裂的 chat / plan / code 三套链路。
- **`/plan` 只读规划模式**：输入 `/plan <需求>` 后进入严格只读模式，Agent 只用 `list_files` / `search_code` / `read_file` 调研，并生成结构化的中文 `implement.md`（背景目标、代码现状、实施方案、改动清单、验证计划、风险）。你确认后可在**同一轮**里直接切入编码实施。
- **主动澄清（A/B/C 选择）**：Agent 遇到需求歧义、缺失边界条件或多条可行技术路线时，会调用 `ask_user_question` 主动暂停并给出候选选项，你选完即无缝续跑。
- **隔离云端沙箱执行（E2B Firecracker MicroVM）**：可插拔 `SandboxProvider` 抽象层驱动云端微虚拟机，内置 7 个安全编码工具（`list_files`、`search_code`、`read_file`、`edit_file`、`write_file`、`run_command`、`git_diff`），支持同会话沙箱复用、路径穿越防护、命令超时与输出截断。沙箱被 E2B 超时释放后可**自动重建并回放已保存的 Unified Diff**。
- **Human-in-the-Loop 三种审阅**：`clarification`（回答问题）、`plan_review`（确认/修改/暂不实施规划）、`publish_pr`（创建 PR / 继续修改 / 结束销毁沙箱），全部通过 LangGraph `interrupt()` + `Command({ resume })` 实现。
- **Trigger.dev 后台长任务 + 实时流**：Vercel 路由只做鉴权与派发（<500ms），LangGraph 在 Worker 中执行，`UIMessageChunk` 直接写入 Trigger.dev Realtime Streams v2，浏览器用 Scoped Public Token 直连订阅，支持断线重连、刷新续订阅与「停止生成」取消 Run。
- **完整 GitHub App OAuth 与最小权限安全**：GitHub 一键登录、授权仓库与分支选择、AES-256-GCM 加密存储用户 Token、Webhook 卸载同步，以及按需签发的**单仓库 1 小时过期 Installation Access Token**（绝不落盘、不入库、不进任务 payload、全程脱敏）。
- **Serverless 级持久化（Neon + Drizzle ORM + PostgresSaver）**：业务数据（用户/会话/安装/任务）通过 Drizzle ORM 持久化到 Neon PostgreSQL；LangGraph 消息历史与中断检查点由 `@langchain/langgraph-checkpoint-postgres` 跨实例持久化，刷新或换实例都能恢复会话与 Diff 审阅态。
- **AI SDK UI Message Stream 流式前端**：`text` / `reasoning` / `dynamic-tool` / `data-*` 结构化卡片（实时计划清单、`implement.md`、澄清卡片、Diff、PR），AI Elements + Streamdown（GFM、代码高亮、Mermaid、数学公式）与 `@pierre/diffs` 彩色 Unified/Split Diff 审阅器。

---

## 系统架构

### 一轮请求的生命周期

```text
浏览器 (useChat + TriggerChatTransport)
  │  POST /api/agent/stream | /api/agent/resume      ← 纯 JSON 派发，< 500ms
  ▼
Next.js Route (Vercel)
  │  鉴权 → 会话归属校验 → 配置检查 → 仓库授权预检 → 并发 409 保护
  │  写入 agent_tasks（active_run_id / active_run_base_msg_count / user_prompt）
  ▼
Trigger.dev 任务派发 (concurrencyKey = threadId)
  │  返回 { runId, publicAccessToken, apiUrl }
  ▼
Trigger.dev Worker（cloudforge-agent-turn，上限 30 分钟）
  │  在 Worker 内存即时签发 GitHub Token → 运行 LangGraph
  │  createUnifiedAgentUiStream() → agentUiStream.pipe(...)（Realtime Streams v2）
  ▼
浏览器直连订阅 Trigger.dev 实时流
     · 从 index 0 重放，刷新 / 切会话自动重连（useChat().resumeStream()）
     · Run 冷启动失败 / 外部取消 / 超时由 subscribeToRun() 兜底成错误提示
```

### LangGraph 单图状态机

```text
START ──► prepare_turn ──► ensure_workspace ──► agent ◄──────────────┐
                                                 │                   │
          ┌──────────────────────────────────────┼───────────────┐   │
          │ 有工具调用且未达轮次上限               │ 本轮产生了改动 │   │
          ▼                                      ▼               │   │
        tools ──(有待回答问题)──► ask_user ──► ensure_workspace   │   │
          │                                                    │   │
          ├──(/plan 已提交)──► plan_review ──(确认/修改)────────┼───┘
          │                        └──(暂不实施)──► END         │
          └──(继续思考)────────────────────────────────────────┘   │
                                                                  │
        collect_diff ──(有 Diff)──► publish_approval ──(继续修改)──┘
              │                          ├──(创建 PR)──► publish_pr ──► cleanup ──► END
              └──(无 Diff)──► END        └──(结束)─────────────────────► cleanup ──► END

/plan 模式尚未提交时：agent ──► finalize_plan ──(文档就绪)──► plan_review
                                      └──(不完整)──► agent
```

---

## 技术栈

| 层级 | 选型 |
| :--- | :--- |
| **前端与全栈框架** | Next.js 16 (App Router) · React 19 · TypeScript · Bun |
| **Agent 编排引擎** | LangGraph (`StateGraph` / `interrupt` / `Command`) · DeepSeek (`deepseek-flash`) |
| **后台长任务与实时流** | Trigger.dev v4 (`task()` · Realtime Streams v2 · Public Access Token) |
| **流式协议与 UI** | Vercel AI SDK v7 (`UIMessageChunk`) · AI Elements · Streamdown · `@pierre/diffs` |
| **云端代码执行沙箱** | E2B (`e2b` Firecracker MicroVM) · 抽象 `SandboxProvider` |
| **数据库与 ORM** | Neon PostgreSQL · Drizzle ORM (`drizzle-orm` / `drizzle-kit`) · `PostgresSaver` |
| **代码托管与鉴权** | GitHub App OAuth · RS256 JWT · 单仓库短期 Installation Token · AES-256-GCM |
| **状态管理** | Zustand v5（SSR 安全 Provider + 领域切片） |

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
│   ├── page.tsx                            # 极薄 Server Component，渲染 <WorkbenchShell />
│   ├── layout.tsx                          # 全局 Provider（Tooltip + Zustand Store）
│   └── api/
│       ├── agent/stream/route.ts           # POST 派发 Agent Run / DELETE 取消并销毁沙箱
│       ├── agent/resume/route.ts           # POST 恢复 HITL 中断（7 种 action）
│       ├── agent/sessions/route.ts         # GET 会话列表 / POST 新建会话（NDJSON 建沙箱+克隆）
│       ├── agent/sessions/[id]/route.ts    # GET 会话快照（消息/Diff/中断/可重连 Run）/ DELETE
│       ├── agent/tasks/route.ts            # GET 最近任务历史
│       ├── auth/github/{login,callback}/   # GitHub App OAuth 登录与回调
│       ├── auth/{me,logout}/               # 当前登录态与登出
│       └── github/{repos,webhook}/         # 已授权仓库 / 分支列表 / Webhook 同步
├── trigger/
│   ├── agent-turn.ts                       # cloudforge-agent-turn：签发临时 Token + 运行 LangGraph
│   └── streams.ts                          # 前后端共享的 Realtime Stream 定义
├── components/
│   ├── ai-elements/                        # AI Elements（conversation/message/reasoning/tool/plan/...）
│   ├── ui/                                 # shadcn/ui 基础组件
│   ├── workbench/                          # 工作台布局、会话侧栏、时间线、Diff 审阅与 HITL 卡片
│   └── DiffViewer.tsx                      # Unified / Split 彩色 Diff 查看器（@pierre/diffs）
├── hooks/
│   ├── use-workbench-chat.ts               # useChat + TriggerChatTransport 的完整编排
│   └── use-auth-bootstrap.ts               # 登录态与 OAuth 回调提示
├── stores/                                 # Zustand（Auth / Sessions / Composer / HITL 切片）
└── lib/
    ├── unified-agent/graph.ts              # 单图状态机（11 个节点）+ 三种 interrupt 协议
    ├── code-agent/
    │   ├── tools.ts                        # 沙箱 7 工具 + ask_user_question / update_plan / submit_plan
    │   ├── github.ts                       # 仓库解析、浅克隆、Token 安全推送与 PR 创建
    │   └── ui-stream.ts                    # LangGraph 流 → AI SDK UIMessageChunk + DB 状态联动
    ├── trigger/server.ts                   # Run 派发 / 巡检 / 取消、Public Token、消息数探测
    ├── sandbox/{types,e2b-provider,registry}.ts # 可插拔沙箱抽象、E2B 实现、会话缓存与跨实例重连
    ├── db/{pool,schema,drizzle,checkpointer,index}.ts # Neon + Drizzle + PostgresSaver
    ├── github-app/client.ts                # RS256 JWT、Installation Token、Webhook 验签
    ├── auth/{crypto,session,user-token}.ts # AES-256-GCM 加密、HttpOnly 会话、Token 刷新
    └── llm/{deepseek,dsml}.ts              # DeepSeek 模型封装与 DSML 工具调用泄漏修复
```

---

## Human-in-the-Loop 交互一览

| 中断类型 | 触发时机 | 可执行操作 |
| :--- | :--- | :--- |
| `clarification` | Agent 需要你拍板（A/B/C 选项，可多选 + 补充说明） | 选择选项并继续 |
| `plan_review` | `/plan` 模式生成 `implement.md` 后 | 确认并开始实施 / 提出修改意见继续规划 / 暂不实施 |
| `publish_pr` | 代码改动就绪并生成 Unified Diff 后 | 创建 PR（可改标题与描述）/ 在同一沙箱继续修改 / 结束并销毁沙箱 |

---

## 常用脚本

- `bun run dev` — 并行启动 Next.js 开发服务器（3000 端口）与 Trigger.dev Worker
- `bun run dev:web` / `bun run trigger:dev` — 单独启动前端 / Worker
- `bun run build` — 生产构建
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

- 目前**没有自动化测试与 ESLint**，改动后请至少执行 `bun run typecheck`，涉及路由/UI/Worker 时执行 `bun run build`。
- GitHub Installation Token 绝不落库、不进 LangGraph 状态、不写入 `.git/config`、不进入 Trigger.dev payload，全部在 Worker 内存即时签发并全程脱敏。
- 修改 `src/trigger/agent-turn.ts`、`src/lib/unified-agent/graph.ts` 等 Worker 侧代码后需要重新部署 Trigger.dev 任务，否则线上仍在跑旧版本。
- 未配置 `DATABASE_URL` 时 LangGraph 会降级为 `MemorySaver`，但 Trigger.dev 仍要求 `TRIGGER_SECRET_KEY`，`/api/agent/stream` 会直接返回配置错误。
