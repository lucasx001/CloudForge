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
| **Agent 编排引擎** | LangGraph (`StateGraph` / `interrupt` / `Command`) · DeepSeek (`deepseek-1017-flash`) |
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
# 1. DeepSeek API（默认统一使用 deepseek-1017-flash）
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-1017-flash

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
    └── llm/deepseek.ts                   # DeepSeek 模型封装 (deepseek-1017-flash)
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
