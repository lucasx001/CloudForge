# ⚒️ CloudForge

**CloudForge** 是一个轻量级网页端 **云端 Coding Agent**（类 OpenAI Codex Cloud），基于 **Next.js + LangGraph + E2B Firecracker 云端沙箱 + Neon PostgreSQL + Drizzle ORM + DeepSeek** 构建。

在同一个网页会话中，你可以自由切换或由系统自动路由：**纯技术对话**、**Plan-and-Solve 方案规划** 与 **云端隔离沙箱改代码**——从拉取 GitHub 仓库、自主检索与编辑源码、运行命令验证，到实时审阅 Unified Diff 并通过 GitHub App 短生命周期 Token 一键推送分支创建 PR，全链路开箱即用，天然适配 **Vercel Serverless** 部署。

---

## 核心特性

- **统一单图 LangGraph 编排（共享上下文）**：`Chat`、`Plan-and-Solve` 与 `Cloud Coding` 合并在同一个 `StateGraph` 与 `thread_id` 下。先聊方案或跑 `/plan`，下一轮直接让它改代码，Agent 无缝继承前文记忆。
- **隔离云端沙箱执行（E2B Firecracker MicroVM）**：通过可插拔 `SandboxProvider` 抽象层驱动云端微虚拟机，内置 7 个安全编码工具（`list_files`、`search_code`、`read_file`、`edit_file`、`write_file`、`run_command`、`git_diff`），支持同一会话沙箱复用、路径穿越防护、命令超时与输出截断。
- **Human-in-the-Loop Diff 审阅与迭代**：修改完成后通过 LangGraph `interrupt()` 暂停，右侧面板实时展示彩色 Unified Diff；你可以**一键推送分支并创建 PR**、**提出修改意见在同一沙箱继续循环修改**，或**仅保留 Diff 并销毁沙箱**。
- **完整 GitHub App OAuth 登录与最小权限安全**：支持 GitHub 一键登录、授权仓库选择器、AES-256-GCM 加密存储用户 Token、Webhook 卸载同步，以及按需签发的**单仓库 1 小时过期 Installation Access Token**（绝不落盘、全程脱敏）。
- **Vercel Serverless 级持久化（Neon + Drizzle ORM + PostgresSaver）**：业务数据通过 Drizzle ORM 持久化至 Neon PostgreSQL，LangGraph 状态与中断检查点通过 `@langchain/langgraph-checkpoint-postgres` 跨 Serverless 实例持久化，支持跨实例重连与清理云端沙箱。
- **高性能 SSE 流式前端体验**：`requestAnimationFrame` 帧合批 + `React.memo` 消息级冻结 + `marked.lexer` 块级冻结 Markdown + 纯 JS 引擎异步单例 Shiki 代码高亮（支持 GFM 表格与一键复制），支持 `/` 斜杠指令（`/auto`、`/code`、`/chat`、`/plan`）。

---

## 系统架构

```text
                       ┌──("chat")──► chat ──────────────────────────────────────────► END
                       │
START ──► router ──────┼──("plan")──► planner ──► solver ◄─(loop)─► synthesizer ────► END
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
                                                                └──► code_agent (同一沙箱迭代)
```

---

## 技术栈

| 层级 | 选型 |
| :--- | :--- |
| **前端与全栈框架** | Next.js 16 (App Router) · React 19 · TypeScript · Bun |
| **Agent 编排引擎** | LangGraph (`StateGraph` / `interrupt` / `Command`) · DeepSeek (`deepseek-flash`) |
| **云端代码执行沙箱** | E2B (`e2b` Firecracker MicroVM) · 抽象 `SandboxProvider` |
| **数据库与 ORM** | Neon PostgreSQL · Drizzle ORM (`drizzle-orm` / `drizzle-kit`) · `PostgresSaver` |
| **代码托管与鉴权** | GitHub App OAuth · RS256 JWT · 单仓库短期 Installation Token · AES-256-GCM |
| **流式渲染** | SSE (`text/event-stream`) · rAF 合批 · `marked.lexer` · `react-markdown` + `remark-gfm` · Shiki |

---

## 快速开始

### 1. 安装依赖

```bash
bun install
cp .env.example .env.local
```

### 2. 配置环境变量（`.env.local` 或 Vercel 环境变量）

```env
# 1. DeepSeek API（默认统一使用 deepseek-flash）
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash

# 2. E2B 云端沙箱（https://e2b.dev/dashboard 免费注册送 $100 额度）
E2B_API_KEY=e2b_your_api_key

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
```

**GitHub App 回调与权限配置：**
- **Callback URL**：`https://<your-domain>/api/auth/github/callback`（本地开发填 `http://localhost:3000/api/auth/github/callback`）
- **Setup URL**：同 Callback URL，勾选 *Redirect on update* 与 *Request user authorization (OAuth) during installation*
- **Webhook URL**：`https://<your-domain>/api/github/webhook`（可选，监听 `Installation` 事件）
- **Repository permissions**：`Contents` (**Read and write**)、`Pull requests` (**Read and write**)、`Metadata` (**Read-only**)

### 3. 启动开发服务

```bash
bun run dev
```

打开 [http://localhost:3000](http://localhost:3000) 即可使用 **CloudForge** 工作台。业务表与 LangGraph 检查点表会在首次请求时自动幂等初始化，也可使用 Drizzle Kit 手动推送：

```bash
bun run db:push
```

---

## 目录结构

```text
src/
├── app/
│   ├── page.tsx                          # CloudForge 统一双栏工作台 UI
│   └── api/
│       ├── agent/{stream,resume,tasks}/  # 统一单图 SSE 流、HITL 恢复与任务历史 API
│       ├── auth/github/{login,callback}/ # GitHub App OAuth 登录与回调
│       ├── auth/{me,logout}/             # 当前登录态与登出
│       └── github/{repos,webhook}/       # 已授权仓库列表与 Webhook 同步
├── components/
│   ├── MarkdownRenderer.tsx              # marked.lexer 块级冻结流式 Markdown
│   ├── CodeBlock.tsx                     # 异步防抖 Shiki 代码高亮与复制
│   └── DiffViewer.tsx                    # 按文件拆分的 Unified Diff 审阅器
└── lib/
    ├── unified-agent/graph.ts            # Chat + Plan & Solve + Cloud Coding 单图状态机
    ├── code-agent/{tools,github,sse}.ts  # 沙箱编码工具集、GitHub PR 封装与 SSE 桥接
    ├── sandbox/{types,e2b-provider,registry}.ts  # 可插拔云端沙箱抽象层
    ├── db/{pool,schema,drizzle,checkpointer,index}.ts # Neon + Drizzle ORM + PostgresSaver
    ├── github-app/client.ts              # RS256 JWT、Installation Token 与 Webhook 验签
    ├── auth/{crypto,session}.ts          # AES-256-GCM 加密与 HttpOnly 会话管理
    └── llm/deepseek.ts                   # DeepSeek 模型封装 (deepseek-flash)
```

---

## 常用脚本

- `bun run dev` — 启动本地 Next.js 开发服务器（3000 端口）
- `bun run build` — 生产构建
- `bun run start` — 启动生产服务
- `bun run typecheck` — TypeScript 静态类型检查
- `bun run db:generate` — 根据 Drizzle Schema 生成 SQL 迁移文件
- `bun run db:push` — 将 Drizzle Schema 直接同步至 Neon PostgreSQL
- `bun run db:studio` — 启动 Drizzle Studio 可视化数据库管理界面

---

## 架构亮点

- **一张图承载三种能力**：`router` 按意图或斜杠指令分流到 `chat`、`planner → solver → synthesizer`、`ensure_workspace → code_agent ⇄ code_tools`，三条路径共享同一个 `thread_id` 与 LangGraph 检查点，因此「先聊方案、再动手改代码」无需任何手动搬运上下文。
- **可插拔云端沙箱抽象层**：`SandboxProvider` / `SandboxSession` 接口把云厂商细节收敛在 `E2BSandboxProvider` 内部，替换执行后端只需新增一个实现；`registry` 以 `threadId → 会话` 做进程内复用并挂空闲 TTL 定时回收，沙箱 ID 作为图状态字段随检查点持久化，Serverless 冷启动后可直接 `provider.connect()` 重连同一个 MicroVM，销毁时也支持远程重连 `kill()` 兜底。
- **工具按权限分层装配**：只读工具（`list_files` / `search_code` / `read_file`）、写入工具（`edit_file` / `write_file` / `run_command` / `git_diff`）与元工具（`update_plan` / `ask_user_question` / `submit_plan`）彼此独立，`createAgentTools(mode)` 按模式裁剪——`/plan` 只拿到只读 + 提问 + 提交方案，从装配层面杜绝规划阶段误改代码。
- **沙箱内三重安全护栏**：`resolveRepoPath` 强制路径落在仓库目录内（拒绝 `../` 穿越），`truncateOutput` 头尾保留截断（默认 12k 字符）避免撑爆上下文窗口，`run_command` 超时夹紧在 5~120s；`redactSecrets` 在 Git 操作报错、SSE 事件与推送日志输出前统一抹除 Token。
- **Human-in-the-Loop 是一等公民**：`publish_approval` 用 LangGraph `interrupt()` 平滑挂起图执行，`/api/agent/resume` 用 `Command` 携带决策恢复；`revise` 直接跳回 `code_agent` 复用**同一沙箱**继续迭代，`approve_pr` 与 `finish` 分别走 PR 推送与 `cleanup`，检查点保证刷新页面或切换实例都不丢审阅现场。
- **Serverless 优先的持久化策略**：`PostgresSaver` 自动 `setup()` 幂等建表承载对话历史与中断检查点，未配置 `DATABASE_URL` 时自动降级 `MemorySaver` 以便零依赖本地调试；PG 连接池、Provider 与会话表统一挂在 `globalThis` 单例上，规避热重启与多实例下的重复初始化。
- **最小权限 GitHub 鉴权链**：RS256 JWT 按需换取**单仓库、1 小时过期**的 Installation Access Token，用完即弃、全程不落盘；用户 Token 以 AES-256-GCM 加密入库，登录态走 HttpOnly Cookie，Webhook 负责安装关系变更后的同步清理。
- **流式渲染的性能分层**：SSE 增量事件先经 `requestAnimationFrame` 帧合批，消息级 `React.memo` 冻结历史气泡，Markdown 用 `marked.lexer` 做块级冻结，代码高亮交由异步单例 Shiki，长对话逐字输出依然稳定。
- **模型工具调用兼容层**：`dsml.ts` 兜底解析模型偶发输出的 DSML 标记（含未闭合块与残留标签），转换为标准 `tool_call` 并清理正文，避免非结构化输出打断工具调用循环。
