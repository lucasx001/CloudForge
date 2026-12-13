import type {
  AIMessage,
  AIMessageChunk,
  BaseMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import type { ModelProviderId } from "@/lib/llm/catalog";

export type LlmToolChoice = "auto" | "none";

export interface StepTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheMissInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  totalTokens: number;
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
}
