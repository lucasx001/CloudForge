import {
  DEFAULT_LLM_MODEL,
  type ModelProviderId,
  inferProviderIdFromModel,
} from "@/lib/llm/catalog";
import { deepSeekProvider } from "@/lib/llm/providers/deepseek";
import type { LlmProvider } from "@/lib/llm/types";

const PROVIDER_REGISTRY = new Map<ModelProviderId, LlmProvider>([
  [deepSeekProvider.id, deepSeekProvider],
]);

export interface ResolvedLlmTarget {
  provider: LlmProvider;
  providerId: ModelProviderId;
  modelId: string;
}

/**
 * 动态注册或覆盖一个 LLM Provider 实现（便于后续扩展 OpenAI / Gemini / MiniMax 或测试替换）。
 */
export function registerLlmProvider(provider: LlmProvider): void {
  PROVIDER_REGISTRY.set(provider.id, provider);
}

export function getLlmProvider(
  providerId: ModelProviderId
): LlmProvider | undefined {
  return PROVIDER_REGISTRY.get(providerId);
}

export function getRegisteredLlmProviders(): LlmProvider[] {
  return Array.from(PROVIDER_REGISTRY.values());
}

/**
 * 解析最终使用的模型 ID（调用方传入 > DEFAULT_LLM_MODEL > DEEPSEEK_MODEL > 内置默认模型）。
 */
export function resolveLlmModel(rawModel?: string): string {
  return (
    rawModel?.trim() ||
    process.env.DEFAULT_LLM_MODEL?.trim() ||
    process.env.DEEPSEEK_MODEL?.trim() ||
    DEFAULT_LLM_MODEL
  );
}

/**
 * 将模型名称路由到对应的 LlmProvider 实例。
 */
export function resolveLlmTarget(rawModel?: string): ResolvedLlmTarget {
  const modelId = resolveLlmModel(rawModel);
  const providerId = inferProviderIdFromModel(modelId);
  const provider = PROVIDER_REGISTRY.get(providerId);

  if (!provider) {
    throw new Error(
      `模型 "${modelId}" 所属的 Provider (${providerId}) 尚未启用或未注册。`
    );
  }

  return { provider, providerId, modelId };
}

/**
 * 聚合所有已注册 Provider 的敏感密钥，供日志与流式输出统一脱敏。
 */
export function getAllLlmSecrets(): Array<string | undefined> {
  const secrets: Array<string | undefined> = [];
  for (const provider of PROVIDER_REGISTRY.values()) {
    secrets.push(...provider.getSecretsForRedaction());
  }
  return secrets;
}

/**
 * 对跨 Provider 持久化的历史文本依次执行所有已注册 Provider 的协议清洗，
 * 避免同一会话切换模型时遗留某一厂商的特殊标记。
 */
export function cleanTextAcrossProviders(rawText: string): string {
  let result = rawText;
  for (const provider of PROVIDER_REGISTRY.values()) {
    if (!result) break;
    result = provider.cleanMessageText(result);
  }
  return result;
}
