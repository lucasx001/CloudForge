import { defineConfig } from "@trigger.dev/sdk";

// Trigger.dev CLI（dev / deploy）会从 `.env` / `.env.local` / `process.env` 解析
// `TRIGGER_PROJECT_REF` 并在评估本文件后通过 `overrides.project` 覆盖 `project`；
// 云端构建的 indexer 子进程（TRIGGER_INDEXING=1）也不会在 process.env 注入该变量。
// 因此这里不能在模块顶层因 `process.env.TRIGGER_PROJECT_REF` 为空而 throw。
const project = process.env.TRIGGER_PROJECT_REF?.trim() ?? "";

export default defineConfig({
  project,
  runtime: "node",
  logLevel: "log",
  // 默认单轮 Agent 执行上限 30 分钟；触发 HITL interrupt 时 Run 会直接退出不计费
  maxDuration: 1800,
  retries: {
    enabledInDev: false,
    default: {
      // LangGraph 编码任务包含 LLM 与沙箱写操作，禁止盲目自动重试
      maxAttempts: 1,
    },
  },
  dirs: ["./src/trigger"],
});
