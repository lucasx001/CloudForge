# @cloudforge/repo-context

零外部依赖的仓库规范（Instructions）与技能（Skills）渐进式发现、匹配与运行时注入引擎。

## 导出入口

- `@cloudforge/repo-context`（`src/index.ts`）：100% 纯 TypeScript 实现，不导入任何 Node 内置模块，可安全用于 Next.js Client Component、Edge / Browser 与 Worker。
- `@cloudforge/repo-context/node`（`src/node.ts`）：基于 `node:fs/promises` + `node:path` 的本地文件系统适配器 `createNodeFsRepoAdapter(rootDir)`，带严格的仓库根目录越界防护与 `realpath` 解析。

## 支持的标准与目录约定

- **根级规范**：`AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`、`.claude/CLAUDE.md`、`CLAUDE.local.md`（支持根目录大小写不敏感回退，如 `Agents.md`、`claude.md`）。
- **`@import` 递归展开与去重**：支持在 `CLAUDE.md` / `AGENTS.md` 中解析相对路径 `@path` 引用（跳过代码块、行内代码、邮箱与无效 npm 包名），最大深度 5 层，共享 `visitedPaths` 避免循环与重复加载。
- **公平预算分配**：根级规范默认总预算 `32_000` 字符（可通过 `maxRootChars` 配置），采用水位线公平分配，防止超大 `AGENTS.md` 饿死较小的 `CLAUDE.md`。
- **路径级规则**：`.claude/rules/**/*.md`（支持 YAML frontmatter 中的 `paths` / `globs` glob 匹配）。
- **嵌套规范**：子目录中的 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`（自动跳过 `node_modules`、`.git`、`.next`、`dist`、`build`、`__pycache__`、`.venv` 以及所有 skills 目录，避免把 skill 内置的汇总 `AGENTS.md` 误判为项目规范）。
- **Skills（渐进式三级加载）**：`.agents/skills`、`.claude/skills`、`.codex/skills`、`.cursor/skills`（默认优先级 `agents > claude > codex > cursor`），按 `realpath` 与规范化名称去重。
  - **Level 1**：启动时仅加载 frontmatter 元数据目录。
  - **Level 2**：通过 `loadSkillDocument` 按需加载 `SKILL.md` 正文与支持文件列表。
  - **Level 3**：通过 `loadSkillDocument({ name, reference })` 加载 skill 目录内的参考文档（严禁 `../` 越界）。

## 运行测试与类型检查

```bash
bun test packages/repo-context
bun run --cwd packages/repo-context typecheck
```
