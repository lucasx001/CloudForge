export type ModelProviderId = "deepseek" | "minimax" | "gpt" | "gemini";

export interface ModelOption {
  id: string;
  label: string;
  providerId: ModelProviderId;
  description?: string;
}

export interface ModelProviderSpec {
  id: ModelProviderId;
  name: string;
  disabled?: boolean;
  placeholderBadge?: string;
  models: ModelOption[];
}

export const DEFAULT_LLM_MODEL = "deepseek-flash";

export const MODEL_PROVIDERS: readonly ModelProviderSpec[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    models: [
      {
        id: DEFAULT_LLM_MODEL,
        label: DEFAULT_LLM_MODEL,
        providerId: "deepseek",
        description: "默认 · 快速响应与编码",
      },
      {
        id: "deepseek-v4-pro",
        label: "deepseek-v4-pro",
        providerId: "deepseek",
        description: "深度推理 · 复杂任务",
      },
    ],
  },
  {
    id: "minimax",
    name: "MiniMax",
    disabled: true,
    placeholderBadge: "即将支持",
    models: [],
  },
  {
    id: "gpt",
    name: "GPT",
    disabled: true,
    placeholderBadge: "即将支持",
    models: [],
  },
  {
    id: "gemini",
    name: "Gemini",
    disabled: true,
    placeholderBadge: "即将支持",
    models: [],
  },
] as const;

const MODEL_TO_PROVIDER_MAP = new Map<string, ModelProviderId>();
for (const provider of MODEL_PROVIDERS) {
  for (const model of provider.models) {
    MODEL_TO_PROVIDER_MAP.set(model.id.toLowerCase(), provider.id);
  }
}

/**
 * 根据模型 ID 解析所属 Provider：
 * 1. 优先匹配内置目录 `MODEL_PROVIDERS`；
 * 2. 支持 `provider/model` 显式前缀写法（如 `gpt/gpt-5`、`gemini/gemini-2.5-pro`）；
 * 3. 按常见模型族前缀自动推断，未命中时回落至默认 Provider (`deepseek`)。
 */
export function inferProviderIdFromModel(rawModelId: string): ModelProviderId {
  const trimmed = rawModelId.trim().toLowerCase();
  if (!trimmed) return "deepseek";

  const exact = MODEL_TO_PROVIDER_MAP.get(trimmed);
  if (exact) return exact;

  if (trimmed.startsWith("deepseek/") || trimmed.startsWith("deepseek-")) {
    return "deepseek";
  }
  if (
    trimmed.startsWith("gpt/") ||
    trimmed.startsWith("openai/") ||
    trimmed.startsWith("gpt-") ||
    /^o[134](?:-|$)/.test(trimmed)
  ) {
    return "gpt";
  }
  if (trimmed.startsWith("gemini/") || trimmed.startsWith("gemini-")) {
    return "gemini";
  }
  if (
    trimmed.startsWith("minimax/") ||
    trimmed.startsWith("minimax-") ||
    trimmed.startsWith("abab")
  ) {
    return "minimax";
  }

  return "deepseek";
}

export function getEnabledProviders(activeModel?: string): ModelProviderSpec[] {
  const enabled = MODEL_PROVIDERS.filter((provider) => !provider.disabled).map(
    (provider) => ({
      ...provider,
      models: [...provider.models],
    })
  );

  const trimmed = activeModel?.trim();
  if (
    trimmed &&
    !enabled.some((provider) =>
      provider.models.some((item) => item.id === trimmed)
    )
  ) {
    const inferredId = inferProviderIdFromModel(trimmed);
    const targetProvider =
      enabled.find((provider) => provider.id === inferredId) ?? enabled[0];
    if (targetProvider) {
      targetProvider.models.unshift({
        id: trimmed,
        label: trimmed,
        providerId: targetProvider.id,
        description: "当前环境配置",
      });
    }
  }

  return enabled;
}

export function getEnabledProviderModels(activeModel?: string): ModelOption[] {
  return getEnabledProviders(activeModel).flatMap(
    (provider) => provider.models
  );
}

export function getDisabledPlaceholderProviders(): ModelProviderSpec[] {
  return MODEL_PROVIDERS.filter((provider) => provider.disabled);
}
