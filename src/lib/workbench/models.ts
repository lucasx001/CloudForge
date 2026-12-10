import { DEFAULT_MODEL_LABEL } from "@/lib/chat/types";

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

export const MODEL_PROVIDERS: readonly ModelProviderSpec[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    models: [
      {
        id: DEFAULT_MODEL_LABEL,
        label: DEFAULT_MODEL_LABEL,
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

export function getEnabledProviderModels(activeModel?: string): ModelOption[] {
  const deepseek = MODEL_PROVIDERS.find((p) => p.id === "deepseek");
  const presets = deepseek ? [...deepseek.models] : [];
  const trimmed = activeModel?.trim();
  if (trimmed && !presets.some((item) => item.id === trimmed)) {
    presets.unshift({
      id: trimmed,
      label: trimmed,
      providerId: "deepseek",
      description: "当前环境配置",
    });
  }
  return presets;
}

export function getDisabledPlaceholderProviders(): ModelProviderSpec[] {
  return MODEL_PROVIDERS.filter((provider) => provider.disabled);
}
