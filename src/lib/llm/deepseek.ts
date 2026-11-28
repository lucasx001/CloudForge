import { AIMessageChunk } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-1017-flash";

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

export function createDeepSeekModel(model?: string): ChatOpenAI {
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
    temperature: 0.7,
    configuration: {
      baseURL,
    },
  });
}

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
