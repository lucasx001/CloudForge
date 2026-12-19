import type {
  AIMessage,
  AIMessageChunk,
  BaseMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import type { ModelProviderId } from "./catalog";

export type LlmToolChoice = "auto" | "none";

export interface StepTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheMissInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface StepLlmTiming {
  startedAt: number;
  firstTokenAt?: number;
  finishedAt: number;
  /** 首 Token 延迟（毫秒），涵盖正文、思考内容或工具调用首个 delta */
  ttftMs: number;
  /** 纯解码生成耗时（毫秒，finishedAt - firstTokenAt；极短回复时退化为 totalDurationMs） */
  generationDurationMs: number;
  /** 单次 LLM 请求总耗时（毫秒，不含沙箱工具与人工中断） */
  totalDurationMs: number;
}

export interface AggregatedTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheMissInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Prompt 缓存命中率（0 ~ 1 小数，前端按百分比展示） */
  cacheHitRate?: number;
  /** 累计 LLM 推理调用次数 */
  llmCallCount?: number;
  /** 累计纯解码耗时（毫秒） */
  generationDurationMs?: number;
  /** 累计 LLM 请求耗时（毫秒，不含工具执行与人工暂停） */
  llmTotalDurationMs?: number;
  /** 首字延迟 TTFT（毫秒，多步调用时为平均值） */
  ttftMs?: number;
  /** Token 输出速率（tokens/s，按 outputTokens / (generationDurationMs / 1000) 计算） */
  outputTokensPerSec?: number;
}

export interface LlmInvokeParams {
  model: string;
  systemPrompt: string;
  messages: BaseMessage[];
  tools?: StructuredToolInterface[];
  toolChoice?: LlmToolChoice;
  /** 可选缓存/路由粘性键（如仓库名或 threadId），供支持 prompt_cache_key 等特性的 Provider 使用 */
  cacheKey?: string;
  temperature?: number;
  /** 透传给底层 LangChain Runnable，确保 LangGraph `streamMode: ["messages"]` 正常捕获流式事件 */
  config?: LangGraphRunnableConfig;
}

export interface LlmStreamDelta {
  textDelta: string;
  reasoningDelta: string;
  usage: StepTokenUsage | null;
}

export interface LlmStreamParser {
  pushChunk(chunk: AIMessageChunk): LlmStreamDelta;
  flush(): { textDelta: string; reasoningDelta: string };
  reset(): void;
}

/**
 * 统一的 LLM Provider 抽象契约：
 * - 上层业务节点（agentNode / finalizePlanNode / ui-stream / API Routes）只面向此接口编程；
 * - 所有厂商差异（SDK 选型、API 协议怪癖、思考块解析、DSML 清洗、Prompt Cache 断点/路由键）全部封装在各自 Provider 内部。
 */
export interface LlmProvider {
  readonly id: ModelProviderId;

  /** 校验当前 Provider 所需的环境变量/密钥是否配置齐全 */
  assertConfigured(): void;

  /** 返回需要在日志与流式输出中脱敏的敏感凭证列表 */
  getSecretsForRedaction(): Array<string | undefined>;

  /** 执行单次模型推理（包含底层模型构建、工具绑定、消息适配与响应归一化） */
  invoke(params: LlmInvokeParams): Promise<AIMessage>;

  /** 创建有状态的流式块解析器（统一解析文本增量、思考过程增量与 Token 用量） */
  createStreamParser(): LlmStreamParser;

  /** 清洗持久化历史文本中可能残留的该厂商协议标记 */
  cleanMessageText(rawText: string): string;

  /** 提取单条 AIMessage / AIMessageChunk 的 Token 与缓存命中统计 */
  extractMessageUsage(msg: AIMessage | AIMessageChunk): StepTokenUsage | null;

  /** 提取单条 AIMessage / AIMessageChunk 的 LLM 耗时打点（TTFT / 解码耗时） */
  extractMessageTiming(msg: AIMessage | AIMessageChunk): StepLlmTiming | null;
}
