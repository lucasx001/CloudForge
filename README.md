<div align="center">

![CloudForge — 云端 Coding Agent 工作台](./docs/images/cloudforge-hero.png)

# ⚒️ CloudForge

**打开浏览器，就能让 AI 团队接管你的 GitHub 仓库**

从技术问答、架构规划、多代理并行协作，到云端改码、可视化 Diff 审阅与 Pull Request 交付——一站式云端 Coding Agent 工作台。

![Cloud Coding Agent](https://img.shields.io/badge/Cloud_Agent-Browser_Native-6d28d9?style=flat-square)
![Workflow](https://img.shields.io/badge/Workflow-%2Fplan_%C2%B7_%2Fsubagent_%C2%B7_%2Fcompact-0891b2?style=flat-square)
![Sandbox](https://img.shields.io/badge/Sandbox-Isolated_Cloud_VM-059669?style=flat-square)
![GitHub](https://img.shields.io/badge/GitHub-Diff_%26_PR_Ready-181717?style=flat-square)

</div>

---

## 产品简介

**CloudForge** 是面向开发者与工程团队的**网页端云端 Coding Agent**。

无需在本地折腾环境、拉取分支或担心大模型乱改代码。只需连接一个 GitHub 仓库，CloudForge 就会在云端为你准备独立的工作空间：你可以像搭档资深工程师一样直接提问、用 `/plan` 先对齐方案、用 `/subagent` 调度多个专职子代理并行攻坚，所有改动最终都会以清晰的 **Diff 审阅视角**交给你把关——确认无误，一键 Commit、Push 或发起 PR。

> 关掉标签页、切换会话、刷新浏览器，云端任务依然持续推进，回来即可无缝衔接进度。

---

## 核心亮点

### 1. 一条对话，贯通研发全流程
- **自由对话与直接改码**：不用反复切换工具——同一个会话里既能做仓库问答与排查，也能直接完成多文件重构与命令验证。
- **`/plan` 先规划，再动手**：以严格只读的方式调研仓库，输出结构化的 `implement.md` 实施计划；你确认批准后，Agent 会立即切入编码实施，避免返工和跑偏。
- **`/subagent` 组建你的 AI 研发小队**：遇到复杂任务时，自动拆解并派发**探索、评审、验证、编码**等隔离上下文的子代理协作推进——每个子代理的执行轨迹都独立可查，既快又透明。
- **`/compact` 长会话无忧压缩**：自动摘要历史上下文并保留关键约束与代码脉络，让长线迭代始终保持清晰与专注。
- **主动澄清，不盲猜需求**：面对歧义或技术选型分歧时，Agent 会暂停并给出清晰的 A/B/C 选项（支持多选与补充说明），拍板后无缝继续。

### 2. 云端隔离工作区与可视化代码审阅
- **每会话独立云端环境**：代码修改、构建与测试全部运行在隔离的云端工作区中，不污染你的本地机器，即使环境因闲置释放也能自动恢复并还原变更。
- **双视角 Diff 审阅**：右侧工作区清晰区分「本地未提交变更」与「整分支变更 vs 基线分支」，支持 Unified / Split 对比、文件树浏览与规划文档预览。
- **完整 Git 与 PR 闭环**：随时编辑 Commit Message、一键 Commit & Push 或发起/更新 PR；PR 合并或关闭后自动回收资源，需要继续迭代时也可重新打开。

### 3. 真正读懂你的仓库规范与专属技能
- 自动识别仓库根目录与子目录中的 `AGENTS.md`、`CLAUDE.md`、路径级规则以及 `.agents` / `.claude` / `.codex` / `.cursor` 下的 Skills。
- 读写文件时按需加载相关规范，并在右侧工作区集中展示已发现的规则与 Skills，点击即可把 `$skill` 插入输入框快速调用。

### 4. 多模态输入与全透明效率观测
- **所见即所改**：支持直接上传设计截图、报错图片以及 PDF / Word / Excel / 源码文档作为任务上下文，排查 UI 与需求文档更高效。
- **实时性能看板**：内嵌上下文窗口进度、Prompt 缓存命中率、平均输出速率（tok/s）、首字延迟与输入/输出统计，每次调用的效率与开销一目了然。
- **多会话并行不断流**：多个仓库任务可以同时在后台运行，自由切换会话或刷新页面都不会丢失进度。
- **浅色 / 深色双主题**：自适应你的日常使用习惯，切换丝滑无闪烁。

---

## 典型使用流程

```text
连接 GitHub 仓库  ──►  输入需求 / /plan 规划  ──►  /subagent 并行协作执行  ──►  可视化审阅 Diff & 提交 PR
```

1. **选择仓库与基线分支**：通过 GitHub 登录并一键创建独立云端会话。
2. **对齐目标**：直接下达指令，或使用 `/plan` 先审查实施方案，遇到分歧通过选项卡片快速决策。
3. **云端协作实施**：Agent 在隔离环境中检索、改码、跑测试，复杂任务可配合 `/subagent` 分工推进。
4. **审阅与交付**：在右侧面板核对每一行变更，满意后一键 Commit & Push 或创建 Pull Request。

---

## 适用场景

- **日常功能开发与 Bug 修复**：把明确的需求交给云端 Agent 完成实现与验证，你专注于评审与关键决策。
- **陌生仓库快速上手**：只读探索架构、梳理调用链路，几分钟生成可落地的改造方案。
- **多模块重构与代码审查**：派发多个子代理分别调研、修改与交叉评审，兼顾速度与质量。
- **随时随地云端编码**：不依赖本地高性能设备或复杂开发环境，打开浏览器即可推进项目。

---

## 安全与掌控感

- **最小权限授权**：按需连接你的 GitHub 仓库，所有代码改动与推送均以你的明确操作为准。
- **临时凭证不落盘**：仓库访问凭证仅在任务执行期间临时使用，敏感信息自动脱敏。
- **随时可中止、可回溯**：会话记录、规划文档与代码变更全程留痕，任务结束即可自动销毁沙箱。

---

## 项目文件树

```text
cloudforge/
├── package.json                       # 工作区根配置与统一脚本入口
├── .env.example                       # 环境变量模板
├── configs/
│   └── ts/                            # 共享 TypeScript 配置
├── packages/
│   ├── db/                            # 数据库 Schema、SQL 迁移与会话持久化
│   ├── llm/                           # 模型目录、Provider 适配与用量统计
│   ├── sandbox/                       # 云端沙箱抽象与 E2B 实现
│   └── repo-context/                  # 仓库规范（AGENTS.md / CLAUDE.md）与 Skills 引擎
├── scripts/
│   ├── build-e2b-template.ts          # 构建自定义高配 E2B 沙箱模板
│   └── reset-db.ts                    # 数据库重置脚本
├── docs/
│   └── images/
│       └── cloudforge-hero.png        # README 产品宣传图
└── apps/
    └── web/                           # Web 工作台与后台任务入口
        ├── trigger.config.ts          # 后台任务运行时配置
        ├── vercel.json                # 部署配置
        └── src/
            ├── app/                   # 页面路由、布局与 API 端点
            ├── actions/               # 服务端 Actions
            ├── trigger/               # 长耗时后台任务与实时流
            ├── components/            # 工作台 UI、AI 交互组件与 Diff 审阅器
            ├── hooks/                 # 多会话流式同步与附件上传 Hooks
            ├── stores/                # 客户端状态管理
            └── lib/                   # Agent 工作流、工具集、附件、沙箱与鉴权
```

---

## 启动方式

### 1. 安装依赖

```bash
bun install
```

### 2. 配置环境变量

```bash
cp .env.example apps/web/.env.local
```

参照 [`.env.example`](./.env.example) 填入所需服务密钥（DeepSeek、E2B、PostgreSQL、GitHub App、Trigger.dev；若启用附件功能，额外配置 Cloudflare R2）。

### 3. 初始化数据库

```bash
bun run db:migrate
```

> 若启用附件直传功能，可按需执行 `bun run r2:setup-cors` 配置跨域规则。  
> 若需更高内存的云端沙箱模板，可执行 `bun run e2b:build-template`。

### 4. 启动本地服务

```bash
bun run dev
```

启动后访问 [http://localhost:3000](http://localhost:3000)，使用 GitHub 登录即可创建你的第一个云端会话。

> 提示：`bun run dev` 会并行启动 Web 服务（`:3000`）与 Trigger.dev 本地 Worker；如需单独启动，可使用 `bun run dev:web` 或 `bun run trigger:dev`。
