import { defineConfig } from "@trigger.dev/sdk";

// 云端构建的 indexer 子进程（TRIGGER_INDEXING=1）只会注入 Trigger.dev Dashboard 环境变量，
// 不会继承容器 ENV 中的 TRIGGER_PROJECT_REF，且该阶段不读取 config.project。
const project = process.env.TRIGGER_PROJECT_REF?.trim();
const isCloudIndexing = process.env.TRIGGER_INDEXING === "1";

if (!project && !isCloudIndexing) {
  throw new Error(
    "缺少必需的环境变量 TRIGGER_PROJECT_REF（形如 proj_xxxxxxxxxxxx），请在本地 .env 或 CI 部署环境中配置。"
  );
}

export default defineConfig({
  project: project ?? "",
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
