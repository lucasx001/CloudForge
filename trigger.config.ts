import { defineConfig } from "@trigger.dev/sdk";

const project = process.env.TRIGGER_PROJECT_REF?.trim();

if (!project) {
  throw new Error(
    "缺少必需的环境变量 TRIGGER_PROJECT_REF（形如 proj_xxxxxxxxxxxx），请在本地 .env 或 Trigger.dev 部署环境中配置。"
  );
}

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
