export type ModelProviderId = "deepseek" | "minimax" | "gpt" | "gemini";

export interface ModelOption {
  id: string;
  label: string;
  providerId: ModelProviderId;
  description?: string;
  /** 模型最大上下文窗口（Token 数），客户端与服务端共享 */
  contextWindow: number;
  /** 单次输出最大 Token 数（可选） */
  maxOutputTokens?: number;
}

export interface ModelProviderSpec {
  id: ModelProviderId;
  name: string;
  disabled?: boolean;
  placeholderBadge?: string;
  models: ModelOption[];
}

export const DEFAULT_LLM_MODEL = "deepseek-flash";
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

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
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
      },
      {
        id: "deepseek-v4-pro",
        label: "deepseek-v4-pro",
        providerId: "deepseek",
        description: "深度推理 · 复杂任务",
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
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
const MODEL_CONTEXT_WINDOW_MAP = new Map<string, number>();
for (const provider of MODEL_PROVIDERS) {
  for (const model of provider.models) {
    const key = model.id.toLowerCase();
    MODEL_TO_PROVIDER_MAP.set(key, provider.id);
    MODEL_CONTEXT_WINDOW_MAP.set(key, model.contextWindow);
  }
}

/**
 * 解析模型的上下文窗口大小（客户端安全，无环境变量依赖）：
 * 1. 优先匹配内置目录 `MODEL_PROVIDERS`（兼容 `provider/model` 写法）；
 * 2. 按常见模型族前缀推断常见窗口大小；
 * 3. 回退到 `DEFAULT_CONTEXT_WINDOW_TOKENS` (128,000)。
 */
export function getModelContextWindow(rawModelId?: string): number {
  const trimmed = rawModelId?.trim().toLowerCase() ?? "";
  if (!trimmed) return DEFAULT_CONTEXT_WINDOW_TOKENS;

  const exact = MODEL_CONTEXT_WINDOW_MAP.get(trimmed);
  if (exact) return exact;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const withoutPrefix = trimmed.slice(slashIdx + 1);
    const byBare = MODEL_CONTEXT_WINDOW_MAP.get(withoutPrefix);
    if (byBare) return byBare;
  }

  if (trimmed.includes("gemini-2.5") || trimmed.includes("gemini-1.5")) {
    return 1_000_000;
  }
  if (trimmed.includes("claude-")) {
    return 200_000;
  }
  if (trimmed.includes("gpt-5") || trimmed.includes("gpt-4.1")) {
    return 400_000;
  }
  if (trimmed.includes("gpt-4o") || /^o[134](?:-|$)/.test(trimmed)) {
    return 128_000;
  }
  if (trimmed.includes("deepseek")) {
    return 128_000;
  }

  return DEFAULT_CONTEXT_WINDOW_TOKENS;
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
        contextWindow: getModelContextWindow(trimmed),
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
