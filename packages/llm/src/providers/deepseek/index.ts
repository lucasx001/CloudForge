import { AsyncLocalStorage } from "node:async_hooks";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatModelStreamEvent } from "@langchain/core/language_models/event";
import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  HumanMessage,
  SystemMessage,
} from "@langchain/core/messages";
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs";
import {
  type BaseChatOpenAIFields,
  ChatOpenAI,
  ChatOpenAICompletions,
  type OpenAIClient,
} from "@langchain/openai";
import {
  CLOUDFORGE_TIMING_METADATA_KEY,
  buildStepLlmTiming,
  extractChunkText,
  extractMessageText,
  extractStandardMessageTiming,
  extractStandardMessageUsage,
} from "../../message-utils";
import {
  createDsmlStreamFilter,
  parseDsmlToolCalls,
  stripDsmlMarkup,
} from "./dsml";
import type {
  LlmInvokeParams,
  LlmProvider,
  LlmStreamParser,
  StepLlmTiming,
  StepTokenUsage,
} from "../../types";

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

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

function hasObservableOutputToken(chunk: AIMessageChunk): boolean {
  if (extractChunkText(chunk).length > 0) {
    return true;
  }
  if (extractDeepSeekReasoningText(chunk).length > 0) {
    return true;
  }
  if (
    Array.isArray(chunk.tool_call_chunks) &&
    chunk.tool_call_chunks.some((tc) => Boolean(tc.name || tc.args))
  ) {
    return true;
  }
  if (Array.isArray(chunk.tool_calls) && chunk.tool_calls.length > 0) {
    return true;
  }
  return false;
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
    const startedAt = Date.now();
    let firstTokenAt: number | undefined;
    const iterator = super._streamResponseChunks(messages, options, runManager);
    while (true) {
      const next = await reasoningMessagesStorage.run(messages, () =>
        iterator.next()
      );
      if (next.done) return;
      const genChunk = next.value;
      const msg = genChunk.message;

      if (AIMessageChunk.isInstance(msg)) {
        if (firstTokenAt === undefined && hasObservableOutputToken(msg)) {
          firstTokenAt = Date.now();
        }
        // 在末条携带 usage 的 chunk 被 super 转发给 handleLLMNewToken 之前原地挂上耗时打点，
        // 从而同时被 LangGraph streamMode:"messages" 实时捕获并随最终 AIMessage 持久化到 Checkpoint。
        if (extractStandardMessageUsage(msg) !== null) {
          const finishedAt = Date.now();
          const timing = buildStepLlmTiming(
            startedAt,
            firstTokenAt,
            finishedAt
          );
          msg.response_metadata = {
            ...msg.response_metadata,
            [CLOUDFORGE_TIMING_METADATA_KEY]: timing,
          };
        }
      }

      yield genChunk;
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

function getDeepSeekApiKey(): string {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "未配置 DEEPSEEK_API_KEY。请在环境变量或 .env.local 中填写 DEEPSEEK_API_KEY=sk-..."
    );
  }
  return apiKey;
}

function normalizeDeepSeekModelId(model: string): string {
  const trimmed = model.trim();
  return trimmed.toLowerCase().startsWith("deepseek/")
    ? trimmed.slice("deepseek/".length)
    : trimmed;
}

function createDeepSeekChatModel(
  model: string,
  options?: { temperature?: number }
): ChatOpenAI {
  const apiKey = getDeepSeekApiKey();
  const baseURL =
    process.env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL;

  const sharedFields: BaseChatOpenAIFields = {
    apiKey,
    model: normalizeDeepSeekModelId(model),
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

function extractDeepSeekReasoningText(chunk: AIMessageChunk): string {
  const reasoning = chunk.additional_kwargs?.reasoning_content;
  return typeof reasoning === "string" ? reasoning : "";
}

class DeepSeekLlmProvider implements LlmProvider {
  readonly id = "deepseek" as const;

  assertConfigured(): void {
    getDeepSeekApiKey();
  }

  getSecretsForRedaction(): Array<string | undefined> {
    return [process.env.DEEPSEEK_API_KEY];
  }

  async invoke(params: LlmInvokeParams): Promise<AIMessage> {
    const baseLlm = createDeepSeekChatModel(params.model, {
      temperature: params.temperature,
    });

    const tools = params.tools ?? [];
    const hasTools = tools.length > 0;
    const disableToolCalls = params.toolChoice === "none";
    const runnable = hasTools
      ? disableToolCalls
        ? baseLlm.bindTools(tools, { tool_choice: "none" })
        : baseLlm.bindTools(tools)
      : baseLlm;

    const inputMessages: BaseMessage[] = [
      new SystemMessage(params.systemPrompt),
      ...params.messages,
    ];

    const rawResponse = await runnable.invoke(inputMessages, params.config);
    const rawContentText = extractMessageText(rawResponse.content);
    const parsedDsml = parseDsmlToolCalls(rawContentText);

    if (!parsedDsml.hasDsml) {
      return rawResponse;
    }

    const allowedToolNames = new Set<string>(tools.map((t) => t.name));
    const existingCalls = Array.isArray(rawResponse.tool_calls)
      ? rawResponse.tool_calls
      : [];
    const recoveredCalls =
      hasTools && !disableToolCalls
        ? parsedDsml.toolCalls.filter((call) => allowedToolNames.has(call.name))
        : [];

    return new AIMessage({
      content: parsedDsml.cleanText,
      tool_calls: [...existingCalls, ...recoveredCalls],
      additional_kwargs: rawResponse.additional_kwargs,
      response_metadata: rawResponse.response_metadata,
      usage_metadata: rawResponse.usage_metadata,
      id: rawResponse.id,
    });
  }

  createStreamParser(): LlmStreamParser {
    const textDsmlFilter = createDsmlStreamFilter();
    const reasoningDsmlFilter = createDsmlStreamFilter();

    return {
      pushChunk(chunk: AIMessageChunk) {
        const rawText = extractChunkText(chunk);
        const rawReasoning = extractDeepSeekReasoningText(chunk);
        return {
          textDelta: rawText ? textDsmlFilter.push(rawText) : "",
          reasoningDelta: rawReasoning
            ? reasoningDsmlFilter.push(rawReasoning)
            : "",
          usage: extractStandardMessageUsage(chunk),
        };
      },
      flush() {
        return {
          textDelta: textDsmlFilter.flush(),
          reasoningDelta: reasoningDsmlFilter.flush(),
        };
      },
      reset() {
        textDsmlFilter.reset();
        reasoningDsmlFilter.reset();
      },
    };
  }

  cleanMessageText(rawText: string): string {
    return stripDsmlMarkup(rawText);
  }

  extractMessageUsage(msg: AIMessage | AIMessageChunk): StepTokenUsage | null {
    return extractStandardMessageUsage(msg);
  }

  extractMessageTiming(msg: AIMessage | AIMessageChunk): StepLlmTiming | null {
    return extractStandardMessageTiming(msg);
  }
}

export const deepSeekProvider = new DeepSeekLlmProvider();
