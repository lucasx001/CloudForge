import { AsyncLocalStorage } from "node:async_hooks";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatModelStreamEvent } from "@langchain/core/language_models/event";
import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs";
import {
  type BaseChatOpenAIFields,
  ChatOpenAI,
  ChatOpenAICompletions,
  type OpenAIClient,
} from "@langchain/openai";

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";

// 工具调用与代码生成场景使用较低温度，减少 DeepSeek 在 DSML 特殊分隔符上的采样漂移
const DEFAULT_DEEPSEEK_TEMPERATURE = 0.2;

const reasoningMessagesStorage = new AsyncLocalStorage<BaseMessage[]>();

/**
 * 按 DeepSeek Thinking + Multi-turn Tool Calling 协议，为当前用户回合内（最后一个 HumanMessage 之后）
 * 的 assistant 消息回传 `reasoning_content`，避免 `@langchain/openai` 默认丢弃该字段导致多轮工具调用退化或 DSML 泄漏。
 */
function attachDeepSeekReasoningContent<
  T extends
    | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
    | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
>(request: T, sourceMessages: BaseMessage[] | undefined): T {
  if (!sourceMessages || sourceMessages.length === 0) {
    return request;
  }

  let lastHumanIdx = -1;
  for (let i = sourceMessages.length - 1; i >= 0; i -= 1) {
    if (HumanMessage.isInstance(sourceMessages[i])) {
      lastHumanIdx = i;
      break;
    }
  }

  const assistantMeta: Array<{ inCurrentTurn: boolean; reasoning?: string }> = [];
  for (let i = 0; i < sourceMessages.length; i += 1) {
    const msg = sourceMessages[i];
    if (!AIMessage.isInstance(msg)) continue;
    const rawReasoning = msg.additional_kwargs?.reasoning_content;
    assistantMeta.push({
      inCurrentTurn: i > lastHumanIdx,
      reasoning:
        typeof rawReasoning === "string" && rawReasoning.length > 0
          ? rawReasoning
          : undefined,
    });
  }

  if (!assistantMeta.some((m) => m.inCurrentTurn && m.reasoning)) {
    return request;
  }

  let assistantCursor = 0;
  let mutated = false;
  const nextMessages = request.messages.map((param) => {
    if (param.role !== "assistant") {
      return param;
    }
    // 跳过 OpenAI audio 拆分出来的纯 audio 引用消息
    if (
      "audio" in param &&
      param.audio &&
      !("content" in param) &&
      !("tool_calls" in param)
    ) {
      return param;
    }

    const meta = assistantMeta[assistantCursor];
    assistantCursor += 1;

    if (meta?.inCurrentTurn && meta.reasoning) {
      mutated = true;
      return {
        ...param,
        reasoning_content: meta.reasoning,
      };
    }

    return param;
  });

  if (!mutated) {
    return request;
  }

  return {
    ...request,
    messages: nextMessages,
  };
}

class DeepSeekChatCompletions extends ChatOpenAICompletions {
  override async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    return reasoningMessagesStorage.run(messages, () =>
      super._generate(messages, options, runManager)
    );
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const iterator = super._streamResponseChunks(messages, options, runManager);
    while (true) {
      const next = await reasoningMessagesStorage.run(messages, () =>
        iterator.next()
      );
      if (next.done) return;
      yield next.value;
    }
  }

  override async *_streamChatModelEvents(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatModelStreamEvent> {
    const iterator = super._streamChatModelEvents(messages, options, runManager);
    while (true) {
      const next = await reasoningMessagesStorage.run(messages, () =>
        iterator.next()
      );
      if (next.done) return;
      yield next.value;
    }
  }

  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>>;
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<OpenAIClient.Chat.Completions.ChatCompletion>;
  override completionWithRetry(
    request:
      | OpenAIClient.Chat.ChatCompletionCreateParamsStreaming
      | OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<
    | AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>
    | OpenAIClient.Chat.Completions.ChatCompletion
  > {
    const patched = attachDeepSeekReasoningContent(
      request,
      reasoningMessagesStorage.getStore()
    );
    if (patched.stream) {
      return super.completionWithRetry(patched, requestOptions);
    }
    return super.completionWithRetry(patched, requestOptions);
  }
}

export const DEFAULT_CHAT_SYSTEM_PROMPT =
  "你是一个由 DeepSeek 与 LangGraph 驱动的智能编程与技术助手（类 Codex）。请用清晰、准确、简洁的中文 Markdown 回答用户问题。如果上下文中已有仓库信息、计划或代码改动记录，请自然衔接上下文作答。";

export function resolveDeepSeekModel(model?: string): string {
  return (
    model?.trim() ||
    process.env.DEEPSEEK_MODEL?.trim() ||
    DEFAULT_DEEPSEEK_MODEL
  );
}

export function getDeepSeekApiKey(): string {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "未配置 DEEPSEEK_API_KEY。请在环境变量或 .env.local 中填写 DEEPSEEK_API_KEY=sk-..."
    );
  }
  return apiKey;
}

export function createDeepSeekModel(
  model?: string,
  options?: { temperature?: number }
): ChatOpenAI {
  const apiKey = getDeepSeekApiKey();
  const baseURL =
    process.env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL;
  const resolvedModel = resolveDeepSeekModel(model);

  const sharedFields: BaseChatOpenAIFields = {
    apiKey,
    model: resolvedModel,
    streaming: true,
    streamUsage: true,
    temperature: options?.temperature ?? DEFAULT_DEEPSEEK_TEMPERATURE,
    configuration: {
      baseURL,
    },
  };

  return new ChatOpenAI({
    ...sharedFields,
    // DeepSeek 兼容 OpenAI Chat Completions API，不走 OpenAI Responses API
    useResponsesApi: false,
    // 传入自定义 completions 实例；ChatOpenAI.withConfig() / bindTools() 会自动保留此实例
    completions: new DeepSeekChatCompletions(sharedFields),
  });
}

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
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

export function extractChunkText(chunk: AIMessageChunk): string {
  return extractMessageText(chunk.content);
}

export function extractReasoningText(chunk: AIMessageChunk): string {
  const reasoning = chunk.additional_kwargs?.reasoning_content;
  return typeof reasoning === "string" ? reasoning : "";
}
