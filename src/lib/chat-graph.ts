import {
  AIMessageChunk,
  BaseMessage,
  SystemMessage,
} from "@langchain/core/messages";
import {
  END,
  LangGraphRunnableConfig,
  MemorySaver,
  MessagesValue,
  START,
  StateGraph,
  StateSchema,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";

export const DEEPSEEK_MODELS = [
  "deepseek-chat",
  "deepseek-reasoner",
] as const;

export type DeepSeekModel = (typeof DEEPSEEK_MODELS)[number];

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_DEEPSEEK_MODEL: DeepSeekModel = "deepseek-chat";

export const DEFAULT_SYSTEM_PROMPT =
  "你是一个由 DeepSeek 与 LangGraph 驱动的智能助手。请用清晰、准确、简洁的方式回答用户问题。";

export interface ChatGraphConfigurable {
  thread_id?: string;
  model?: DeepSeekModel;
  systemPrompt?: string;
}

export function isDeepSeekModel(value: unknown): value is DeepSeekModel {
  return (
    typeof value === "string" &&
    (DEEPSEEK_MODELS as readonly string[]).includes(value)
  );
}

export function resolveDeepSeekModel(model?: string): DeepSeekModel {
  if (isDeepSeekModel(model)) {
    return model;
  }
  const envModel = process.env.DEEPSEEK_MODEL?.trim();
  if (isDeepSeekModel(envModel)) {
    return envModel;
  }
  return DEFAULT_DEEPSEEK_MODEL;
}

export function getDeepSeekApiKey(): string {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "未配置 DEEPSEEK_API_KEY。请在项目根目录创建 .env.local 并填写 DEEPSEEK_API_KEY=sk-..."
    );
  }
  return apiKey;
}

export function createDeepSeekModel(model?: DeepSeekModel): ChatOpenAI {
  const apiKey = getDeepSeekApiKey();
  const baseURL =
    process.env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL;
  const resolvedModel = resolveDeepSeekModel(model);

  return new ChatOpenAI({
    apiKey,
    model: resolvedModel,
    // DeepSeek 兼容 OpenAI Chat Completions API，不走 OpenAI Responses API
    useResponsesApi: false,
    streaming: true,
    streamUsage: true,
    // deepseek-reasoner 不建议使用 temperature 参数
    temperature: resolvedModel === "deepseek-reasoner" ? undefined : 0.7,
    configuration: {
      baseURL,
    },
  });
}

export const ChatBotState = new StateSchema({
  messages: MessagesValue,
});

async function callModelNode(
  state: typeof ChatBotState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as ChatGraphConfigurable;
  const model = createDeepSeekModel(configurable.model);
  const systemPrompt =
    configurable.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;

  const inputMessages: BaseMessage[] = [
    new SystemMessage(systemPrompt),
    ...state.messages,
  ];

  // 透传 config，使 LangGraph 的 streamMode: "messages" 可以实时捕获每个 token chunk 并响应 AbortSignal
  const response = await model.invoke(inputMessages, config);

  return {
    messages: [response],
  };
}

// 挂载到 globalThis，避免 Next.js 开发模式热更新导致多轮对话记忆丢失
const globalForChatGraph = globalThis as unknown as {
  __deepseekBotCheckpointer?: MemorySaver;
};

const checkpointer =
  globalForChatGraph.__deepseekBotCheckpointer ?? new MemorySaver();

if (process.env.NODE_ENV !== "production") {
  globalForChatGraph.__deepseekBotCheckpointer = checkpointer;
}

export const chatGraph = new StateGraph(ChatBotState)
  .addNode("chat", callModelNode)
  .addEdge(START, "chat")
  .addEdge("chat", END)
  .compile({ checkpointer });

export function extractChunkText(chunk: AIMessageChunk): string {
  if (typeof chunk.content === "string") {
    return chunk.content;
  }
  if (!Array.isArray(chunk.content)) {
    return "";
  }
  return chunk.content
    .map((block) => {
      if (typeof block === "string") return block;
      if (
        block &&
        typeof block === "object" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        return block.text;
      }
      return "";
    })
    .join("");
}

export function extractReasoningText(chunk: AIMessageChunk): string {
  const reasoning = chunk.additional_kwargs?.reasoning_content;
  return typeof reasoning === "string" ? reasoning : "";
}
