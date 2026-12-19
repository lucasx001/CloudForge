# ⚒️ CloudForge

**CloudForge** 是一款网页端 **云端 Coding Agent**（类 OpenAI Codex Cloud），基于 **Bun Workspaces Monorepo + Next.js 16 (App Router) + LangGraph + Trigger.dev v4 + E2B Firecracker 云端沙箱 + Neon PostgreSQL + Drizzle ORM + Cloudflare R2 + DeepSeek** 构建。

在绑定单个 GitHub 仓库的持久化会话（`/conversations/[threadId]`）中，你可以让 Agent **直接技术问答**、**只读调研并输出 `implement.md` 规划**、**派发多角色子代理并行协作**，或在 **E2B 云端沙箱**中完成多文件重构、命令验证、手动 Commit & Push 与 Pull Request 全生命周期管理。所有长耗时执行均由 **Trigger.dev 后台 Worker**（单轮上限 30 分钟）承载，通过 **Realtime Streams v2** 直推浏览器，支持多会话并发运行不断流、页面刷新自动续传与实时性能观测。

---

## 核心特性

### 1. 统一多模态 Agent 与三轨工作流
- **统一单图编排（共享上下文）**：问答、代码检索、方案规划、子代理协作与云端改码全部收敛在同一个 LangGraph `StateGraph`（12 个节点）与同一个 `thread_id`，固定顺序绑定全部 12 个工具以最大化命中 Prompt KV Cache。
- **`/plan` 只读规划模式**：严格只读调研（`list_files` / `search_code` / `read_file` / `load_skill` + 只读子代理），最终生成结构化 `implement.md` 实施规划并进入审阅；确认批准后在**同一轮任务**内自动切入编码实施。
- **`/subagent` 多代理并行协作**：通过 `delegate_subagent` 派发隔离上下文的子代理，支持 `explore`（只读探索）、`reviewer`（只读评审）、`verifier`（只读验证/运行测试）与 `coder`（局部编码）4 种角色——只读子代理受控并行（≤3 并发），写/验证子代理串行防竞态；每个子代理拥有独立 Checkpoint、实时轨迹流与右侧「子任务」详情抽屉。
- **主动澄清（A/B/C 多选交互）**：面对需求歧义或技术路线权衡，Agent 通过 `ask_user_question` 主动暂停并给出候选项（支持多选与自定义补充），回答后无缝续跑。

### 2. Repository Context & Skills 渐进式引擎（`@cloudforge/repo-context`）
- 自动发现目标仓库的根目录与嵌套 `AGENTS.md` / `CLAUDE.md`（支持 `@import` 递归展开）、`.claude/rules` 路径级规则，以及 `.agents/`、`.claude/`、`.codex/`、`.cursor/` 下的 Skills。
- 支持运行时读写文件时的按需规范注入与 `load_skill` 渐进式加载（Level-2 主文档 + Level-3 参考文件）。
- 右侧工作区悬浮卡片展示已发现的仓库规范与 Skills，支持一键点击插入 `$<skill-name>` 到输入框。

### 3. E2B 云端沙箱、环境快照与双视角代码审阅
- **隔离微虚拟机与容错恢复**：基于 `@cloudforge/sandbox` 可插拔抽象层驱动 E2B Firecracker MicroVM，内置路径穿越防护、命令超时与输出截断；当 E2B 因闲置释放容器时，自动重建沙箱并回放已保存的 Unified Diff。
- **环境快照复用（`repo_env_snapshots`）**：按仓库/分支/lockfile 哈希复用预装依赖的沙箱环境快照，降低冷启动与依赖安装耗时。
- **双视角 Diff & 完整工作区操作**：右侧共用面板支持 **Diff 审阅**（`@pierre/diffs`，区分「本地未提交变更」与「整分支变更 vs base」）、**仓库文件树浏览**、**规划文档预览**与**子代理轨迹查看**；支持随时手动 **Commit & Push**，并与 GitHub PR 状态实时联动（PR 合并/关闭后自动销毁沙箱，支持一键 Reopen PR 并重新分配沙箱）。

### 4. 多模态与文档附件（Cloudflare R2）
- 通过预签名 URL 浏览器直传 Cloudflare R2，内置存储桶容量预算与 95% 阈值保护（`r2_bucket_quotas`）。
- 支持图片（作为多模态视觉输入直接送入模型）以及 PDF / DOCX / XLSX / 文本与源码文件自动解析并挂载到沙箱 `.attachments/` 虚拟目录。

### 5. Trigger.dev 后台长任务、多会话并发池与性能可观测性
- **Server Actions 极速派发 + Realtime Streams v2**：Next.js Server Actions（`src/actions/`）仅做鉴权、预检与派发（<500ms），浏览器通过 Scoped Public Token 直连 Trigger.dev S2 实时流，支持断线重连、刷新续传、`EXPIRED`/崩溃终态精准兜底。
- **多会话并发 `Chat` 实例池 + Next.js 16 `"use cache"`**：每个会话拥有独立的 AI SDK `Chat` 实例，切走运行中的会话不断流，后台按节流同步 TanStack Query 缓存；稳定会话命中服务端 `"use cache"`，实现 0ms 切回。
- **Token 输出速率 & Prompt 缓存命中率实时统计**：在 `@cloudforge/llm` Provider 层流式埋点采集首字延迟（TTFT）、纯解码耗时（排除工具执行与人工等待）与缓存命中/未命中 Token；每完成一次 LLM 调用即实时刷新精确指标，随 Checkpoint 与 `agent_subagents` 持久化，并在**单条回复底部 + Tooltip 明细**、**右侧悬浮卡片会话级汇总**及**子代理卡片/抽屉**统一展示。
- **交互细节**：浅色/深色主题通过 `localStorage` 持久化并在 `<head>` 首帧同步注入防闪烁（支持多标签页同步）；完整 GitHub App OAuth 与最小权限安全模型。

---

## 系统架构

### 1. 请求与实时流生命周期

```mermaid
flowchart LR
    Browser["浏览器<br/>useChat + TriggerChatTransport<br/>(多会话 Chat 池 + TanStack Query)"]
    Action["Next.js Server Action (Vercel)<br/>dispatchAgentTurnAction / Resume<br/>鉴权 · 仓库授权预检 · 并发锁 · <500ms"]
    Trigger["Trigger.dev v4<br/>cloudforge-agent-turn<br/>(concurrencyKey = threadId, 上限 30m)"]
    Worker["Trigger.dev Worker<br/>内存签发单仓库 GitHub Token<br/>LangGraph + E2B + DeepSeek"]
    Stream["Trigger.dev Realtime Streams v2<br/>(cloudforge-agent-ui)"]
    DB[("Neon PostgreSQL<br/>Drizzle 业务表 + PostgresSaver")]

    Browser -->|"Server Action"| Action
    Action -->|"写入 active_run_id"| DB
    Action -->|"tasks.trigger()"| Trigger
    Action -.->|"{ runId, publicAccessToken }"| Browser
    Trigger --> Worker
    Worker <-->|"Checkpoint / Subagents"| DB
    Worker -->|"agentUiStream.pipe()"| Stream
    Stream -->|"ApiClient.fetchStream() + subscribeToRun()"| Browser
```

### 2. Unified LangGraph 单图状态机（12 节点）

```text
START ──► prepare_turn ──► ensure_workspace ──► agent ◄──────────────────────────┐
                                                 │                               │
          ┌──────────────────────────────────────┼───────────────────────────┐   │
          │ tool_calls 且未达步数上限              │ 本轮产生了文件改动          │   │
          ▼                                      ▼                           │   │
        tools ──(含 delegate_subagent)──► run_subagents ─────────────────────┤   │
          │                                (≤3 只读并行 / 写验证串行)           │   │
          ├──(含 ask_user_question)──► ask_user ──► ensure_workspace ────────┤   │
          ├──(/plan 已 submit_plan)──► plan_review ──(approve / revise)──────┼───┘
          │                                └──(cancel_plan)──► END           │
          └──(普通工具批次完成)──────────────────────────────────────────────┘   │
                                                                                 │
        collect_diff ──(有变更)──► publish_approval ──(revise 继续迭代)───────────┘
              │                         ├──(approve_pr)──► publish_pr ──► cleanup ──► END
              └──(无变更)──► END        └──(finish)────────────────────► cleanup ──► END

/plan 模式尚未提交时：agent ──► finalize_plan ──(文档就绪)──► plan_review
                                      └──(未收敛)──► agent
```

### 3. Monorepo 工作区结构

```text
.
├── package.json                           # Bun workspaces 根脚本编排
├── configs/
│   └── ts/                                # @cloudforge/ts-config 共享 TypeScript 预设
├── packages/
│   ├── db/                                # @cloudforge/db：Neon Pool、Drizzle Schema(9 张表)、SQL 迁移、PostgresSaver
│   ├── llm/                               # @cloudforge/llm：模型目录(client-safe)、Provider 注册表、DeepSeek 适配、DSML 恢复、耗时/缓存累加器
│   ├── sandbox/                           # @cloudforge/sandbox：SandboxProvider/Session 抽象、E2B 实现、路径安全与密钥脱敏
│   └── repo-context/                      # @cloudforge/repo-context：CLAUDE.md/AGENTS.md/@import/规则/Skills 发现与渐进加载引擎
├── scripts/
│   ├── build-e2b-template.ts              # 构建 4GB 内存高配 E2B 沙箱模板（ripgrep/node 等）
│   └── reset-db.ts                        # 破坏性清库脚本（需 CONFIRM_DB_RESET=RESET_NEON_DB）
└── apps/
    └── web/                               # @cloudforge/web（Vercel Root Directory: apps/web）
        ├── trigger.config.ts              # Trigger.dev v4 配置（maxDuration: 1800, retries: 1）
        ├── vercel.json                    # Vercel Bun 构建配置
        └── src/
            ├── app/
            │   ├── layout.tsx             # 根布局（防闪烁主题初始化脚本 + QueryProvider + TooltipProvider）
            │   ├── (workbench)/           # 工作台路由组（首页 + /conversations/[threadId]）
            │   └── api/
            │       ├── agent/sessions/    # 会话创建(NDJSON)/快照/删除 + diff/files/git-push/subagents 端点
            │       ├── agent/attachments/ # Cloudflare R2 预签名/完成解析/删除端点
            │       ├── auth/github/       # GitHub App OAuth 登录与回调
            │       └── github/webhook/    # GitHub App 安装事件 Webhook 同步
            ├── actions/                   # Next.js Server Actions（agent / auth / github / sessions）
            ├── trigger/                   # Trigger.dev Worker（agent-turn.ts / streams.ts）
            ├── components/
            │   ├── ai-elements/           # shadcn/ui AI Elements（message/reasoning/tool/plan/code-block/...）
            │   ├── ui/                    # shadcn/ui 基础组件
            │   ├── workbench/             # 工作台壳层、悬浮工作区卡、多页签右侧抽屉、Diff/文件/子代理/用量组件
            │   ├── TimelineRow.tsx        # 备忘录化时间线消息渲染器
            │   └── DiffViewer.tsx         # @pierre/diffs 彩色 Unified / Split Diff 审阅器
            ├── hooks/                     # use-workbench-chat（多会话 Chat 池）/ use-auth-bootstrap
            ├── stores/                    # Zustand v5 SSR 安全 Store（Auth / Sessions / Composer / HITL / Subagent / RepoContext）
            └── lib/
                ├── unified-agent/         # graph.ts（12 节点主图）& subagent-graph.ts（隔离多角色子图）
                ├── code-agent/            # tools.ts（12 工具）、ui-stream.ts、github.ts、pr-lifecycle.ts、commit-message.ts
                ├── chat/                  # types.ts（AI SDK 协议）& hydrate.ts（Checkpoint 全量水合）
                ├── server/                # workbench-data.ts & cached-queries.ts（Next.js "use cache"）
                ├── attachments/           # Cloudflare R2 客户端、配额管理、文档/图片解析与上下文注入
                ├── sandbox/               # E2B 环境快照复用与 Diff 恢复
                ├── trigger/server.ts      # Run 派发 / 巡检 / 取消与 Public Token 签发
                ├── github-app/client.ts   # RS256 JWT、单仓库短期 Installation Token、Webhook 验签
                └── auth/                  # AES-256-GCM 加密、HttpOnly 会话与 Token 自动刷新
```

---

## 技术栈

| 层级 | 选型 |
| :--- | :--- |
| **Monorepo & 运行时** | Bun Workspaces · TypeScript (`strict: true`) |
| **前端与全栈框架** | Next.js 16 (App Router · `"use cache"` · Server Actions) · React 19 |
| **Agent 编排引擎** | LangGraph (`StateGraph` / `interrupt` / `Command` / Subgraph) · DeepSeek (`deepseek-flash` / `deepseek-v4-pro`) |
| **后台长任务与实时流** | Trigger.dev v4 (`task()` · Realtime Streams v2 · Scoped Public Access Token) |
| **流式协议与 UI** | Vercel AI SDK v7 (`@ai-sdk/react`) · Tailwind CSS v4 · shadcn/ui · AI Elements · Streamdown · `@pierre/diffs` |
| **状态与数据缓存** | Zustand v5（SSR 安全 Context Store）· TanStack Query v5 |
| **云端执行沙箱** | E2B (`e2b` Firecracker MicroVM) · 可插拔 `@cloudforge/sandbox` · 环境快照复用 |
| **数据库与对象存储** | Neon PostgreSQL · Drizzle ORM (`drizzle-kit`) · `PostgresSaver` · Cloudflare R2 |
| **代码托管与鉴权** | GitHub App OAuth · RS256 JWT · 单仓库 1h Installation Token · AES-256-GCM |

---

## 内置工具与 Human-in-the-Loop 交互

### 固定 12 工具集（`apps/web/src/lib/code-agent/tools.ts`）

| 工具 | 可用模式 | 说明 |
| :--- | :--- | :--- |
| `list_files` / `search_code` / `read_file` | 全部 | 只读探索仓库目录、`rg` 检索与行号读取 |
| `load_skill` | 全部（含所有子代理） | 按需加载已发现 Skill 的 `SKILL.md` 及参考文件 |
| `delegate_subagent` | 全部 | 派发 `explore` / `reviewer` / `verifier` / `coder` 隔离上下文子代理（`/plan` 下仅允许只读角色） |
| `ask_user_question` | 全部 | 主动暂停并呈现 A/B/C 多选澄清问题 |
| `edit_file` / `write_file` / `run_command` / `git_diff` | `agent` | 精准源码编辑、文件写入、非交互命令执行与 Diff 自检 |
| `update_plan` | `agent` | 原位更新实时执行计划清单卡片（`data-plan`） |
| `submit_plan` | `plan` | 提交完整 `implement.md` 规划文档并触发 `plan_review` |

### 三种 Human-in-the-Loop 中断协议

| 中断类型 | 触发时机 | 可执行操作（`dispatchAgentResumeAction`） |
| :--- | :--- | :--- |
| `clarification` | Agent 需用户拍板决策 | 选择 A/B/C 选项（可多选 + 补充说明）并续跑 |
| `plan_review` | `/plan` 生成 `implement.md` 后 | 确认并立即切入编码实施 / 提修改意见重新规划 / 暂不实施 |
| `publish_pr` | 代码修改完成并采集双视角 Diff 后 | 创建或更新 PR（可改标题/描述）/ 继续在同一沙箱迭代 / 结束并销毁沙箱 |

---

## 快速开始

### 1. 安装依赖与环境变量

```bash
bun install
cp .env.example apps/web/.env.local
```

在 `apps/web/.env.local` 中填写环境变量（详见 [.env.example](./.env.example)）：

| 分组 | 必需变量 | 可选变量 |
| :--- | :--- | :--- |
| **LLM** | `DEEPSEEK_API_KEY` | `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`（默认 `deepseek-flash`）、`AGENT_MAX_CODE_STEPS`、`AGENT_MAX_PLAN_STEPS` |
| **E2B 沙箱** | `E2B_API_KEY` | `E2B_TEMPLATE`（建议用 `bun run e2b:build-template` 构建 4GB 模板）、`E2B_SANDBOX_TIMEOUT_MS` |
| **Neon 数据库** | `DATABASE_URL` | —（推荐使用 Neon Pooled 连接串） |
| **GitHub App** | `APP_URL`、`APP_ENCRYPTION_SECRET`、`GITHUB_APP_ID`、`GITHUB_APP_SLUG`、`GITHUB_APP_CLIENT_ID`、`GITHUB_APP_CLIENT_SECRET`、`GITHUB_APP_PRIVATE_KEY` | `GITHUB_APP_WEBHOOK_SECRET`（启用 Webhook 时必需） |
| **Trigger.dev** | `TRIGGER_PROJECT_REF`、`TRIGGER_SECRET_KEY` | `NEXT_PUBLIC_TRIGGER_API_URL` |
| **Cloudflare R2**（附件功能） | `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET_NAME` | `R2_MAX_STORAGE_BYTES`（默认 10GB）、`R2_STORAGE_THRESHOLD_PERCENT`（默认 95%） |

**GitHub App 配置要点：**
- **Callback URL & Setup URL**：`https://<your-domain>/api/auth/github/callback`（本地为 `http://localhost:3000/api/auth/github/callback`，勾选 *Redirect on update* 与 *Request user authorization (OAuth) during installation*）
- **Webhook URL**：`https://<your-domain>/api/github/webhook`（监听 `Installation` 事件）
- **Repository permissions**：`Contents`（Read and write）、`Pull requests`（Read and write）、`Metadata`（Read-only）

### 2. 初始化数据库与 R2 CORS

```bash
bun run db:migrate      # 应用 packages/db/drizzle/ SQL 迁移（9 张业务表）
bun run r2:setup-cors   # 可选：若启用附件上传，为 Cloudflare R2 配置浏览器直传 CORS
```

> LangGraph Checkpoint 表会在首次运行时由 `PostgresSaver.setup()` 自动幂等创建。

### 3. 启动本地开发

```bash
bun run dev             # 并行启动 Next.js (:3000) 与 Trigger.dev Worker（trigger dev）
```

打开 [http://localhost:3000](http://localhost:3000)，使用 GitHub 登录 → 新建会话选择仓库与基线分支 → 开始编码协作。

> **提示**：本地 `.env.local` 使用 `tr_dev_*` 密钥时，任务会派发到 Trigger.dev `dev` 环境并由本机 `trigger dev` 消费，因此本地务必使用 `bun run dev` 同时启动 Web 与 Worker。

---

## 常用脚本

```bash
bun run dev                  # 并行启动 Next.js (:3000) 与 Trigger.dev Worker
bun run dev:web              # 仅启动 Next.js 开发服务
bun run trigger:dev          # 仅启动 Trigger.dev dev Worker
bun run build                # Next.js 生产构建（apps/web）
bun run start                # 启动生产服务
bun run typecheck            # 全量 5 个 Workspace 的 TypeScript 类型检查
bun test                     # 运行全部单元测试（repo-context / llm / sandbox）
bun run db:generate          # 根据 packages/db/src/schema.ts 生成 Drizzle SQL 迁移
bun run db:migrate           # 执行数据库迁移
bun run db:push              # 直接同步 Drizzle Schema（原型开发）
bun run db:studio            # 启动 Drizzle Studio
bun run trigger:deploy       # 部署 Trigger.dev Worker 任务
bun run e2b:build-template   # 构建 4GB 内存高配 E2B 模板（需 E2B_API_KEY）
bun run r2:setup-cors        # 配置 Cloudflare R2 浏览器直传 CORS 规则
```

---

## 部署指南

1. **Vercel**：导入仓库并将 **Root Directory** 设为 `apps/web`（[apps/web/vercel.json](./apps/web/vercel.json) 已内置 Bun 安装与构建配置），填写上述环境变量（`TRIGGER_SECRET_KEY` 使用 `tr_prod_*`）。
2. **Trigger.dev Cloud**：在项目环境变量中同步 `DATABASE_URL`、`DEEPSEEK_*`、`E2B_*`、`APP_ENCRYPTION_SECRET`、`GITHUB_APP_*`、`R2_*` 等 Worker 侧必需配置。
3. **GitHub Actions CI/CD**（`.github/workflows/`）：
   - `deploy-main.yml`：推送 `main` 时自动执行 `bun run db:migrate`，随后部署 Trigger.dev 生产 Worker（`bun run trigger:deploy -- --env prod --external-id $GITHUB_SHA`）。
   - `build-e2b-template.yml`：手动触发构建高配 E2B 沙箱模板。
   - `reset-neon-db.yml`：手动清库（需二次输入 `RESET_NEON_DB` 确认，可选自动重新迁移）。

---

## 安全不变量与工程约定

- **凭证零落盘 / 零透传**：GitHub 单仓库 Installation Token（1 小时过期）绝不写入 PostgreSQL、LangGraph Checkpoint、`.git/config` 或 Trigger.dev payload，全部在 Worker 内存即时签发；所有输出与报错均经 `redactSecrets()` 脱敏。
- **沙箱边界与多租户隔离**：所有文件操作经 `resolveRepoPath()` 校验防止路径穿越，动态 Shell 参数统一经 `shellQuote()` 转义；所有会话级 API 与 Server Actions 均校验 `agent_tasks.user_id` 归属。
- **验证要求**：改动代码后请运行 `bun run typecheck`，修改共享包后运行 `bun test`，修改页面/组件/Worker 后运行 `bun run build`（注意在本地停掉 `next dev` 后再执行 `build` 以免覆写 `.next`）。
