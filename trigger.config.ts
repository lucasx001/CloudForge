import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  project:
    process.env.TRIGGER_PROJECT_REF?.trim() ||
    "proj_replace_with_your_trigger_project_ref",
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
