# @cloudforge/sandbox

CloudForge 的云端沙箱抽象层与 E2B Firecracker 实现包。

## 目录结构

```text
packages/sandbox/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── index.ts          # 统一出口
│   ├── types.ts          # 沙箱接口契约、路径安全解析、Diff 裁剪、日志脱敏与超时配置
│   ├── e2b-provider.ts   # E2B SandboxProvider 与 SandboxSession 实现
│   └── registry.ts       # 进程级会话注册表（保活续期、自动暂停/销毁与跨实例重连）
└── tests/
    ├── path-security.test.ts   # 路径安全与 shellQuote 单元测试
    └── diff-and-utils.test.ts  # 截断、脱敏、错误识别与环境配置单元测试
```

## 导出入口

- `@cloudforge/sandbox`：完整导出 `types`、`e2b-provider` 与 `registry`
- `@cloudforge/sandbox/types`：仅类型定义与纯工具函数（不依赖 `e2b` SDK）
- `@cloudforge/sandbox/e2b-provider`：`E2BSandboxProvider` 与 `getE2BApiKey`
- `@cloudforge/sandbox/registry`：`getSandboxProvider`、`createSandboxSession`、`getOrConnectSandboxSession`、`pauseSandboxSession`、`evictSandboxSession`、`destroySandboxSession`、`deleteSandboxSnapshot`

## 边界说明

- 本包仅负责底层沙箱抽象、E2B 提供商实现、进程级句柄管理及安全/裁剪工具函数。
- 应用层编排逻辑（如 `env-snapshot.ts`、`restore.ts`）保留在 `apps/web/src/lib/sandbox/` 中。

## 开发与测试

```bash
bun test packages/sandbox     # 运行单元测试
bun run --cwd packages/sandbox typecheck  # TypeScript 类型检查
```
