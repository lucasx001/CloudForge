import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_LLM_MODEL,
  MODEL_PROVIDERS,
  getDisabledPlaceholderProviders,
  getEnabledProviderModels,
  getEnabledProviders,
  inferProviderIdFromModel,
} from "../src/catalog";
import { resolveLlmModel } from "../src/registry";

const ORIGINAL_DEFAULT_LLM_MODEL = process.env.DEFAULT_LLM_MODEL;
const ORIGINAL_DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LLM_MODEL === undefined) {
    delete process.env.DEFAULT_LLM_MODEL;
  } else {
    process.env.DEFAULT_LLM_MODEL = ORIGINAL_DEFAULT_LLM_MODEL;
  }

  if (ORIGINAL_DEEPSEEK_MODEL === undefined) {
    delete process.env.DEEPSEEK_MODEL;
  } else {
    process.env.DEEPSEEK_MODEL = ORIGINAL_DEEPSEEK_MODEL;
  }
});

describe("catalog", () => {
  test("exports expected default model and provider catalog entries", () => {
    expect(DEFAULT_LLM_MODEL).toBe("deepseek-flash");
    expect(MODEL_PROVIDERS.map((p) => p.id)).toEqual([
      "deepseek",
      "minimax",
      "gpt",
      "gemini",
    ]);

    const enabled = getEnabledProviders();
    expect(enabled.map((p) => p.id)).toEqual(["deepseek"]);
    expect(enabled[0].models.some((m) => m.id === DEFAULT_LLM_MODEL)).toBe(
      true
    );

    const disabled = getDisabledPlaceholderProviders();
    expect(disabled.map((p) => p.id)).toEqual(["minimax", "gpt", "gemini"]);
  });

  test("inferProviderIdFromModel matches built-in, explicit prefixes, families, and fallback", () => {
    expect(inferProviderIdFromModel("")).toBe("deepseek");
    expect(inferProviderIdFromModel("  deepseek-flash  ")).toBe("deepseek");
    expect(inferProviderIdFromModel("DEEPSEEK-V4-PRO")).toBe("deepseek");
    expect(inferProviderIdFromModel("deepseek/custom-model")).toBe("deepseek");
    expect(inferProviderIdFromModel("deepseek-coder")).toBe("deepseek");

    expect(inferProviderIdFromModel("gpt/gpt-5")).toBe("gpt");
    expect(inferProviderIdFromModel("openai/o3-mini")).toBe("gpt");
    expect(inferProviderIdFromModel("gpt-4.1")).toBe("gpt");
    expect(inferProviderIdFromModel("o1")).toBe("gpt");
    expect(inferProviderIdFromModel("o3-mini")).toBe("gpt");
    expect(inferProviderIdFromModel("o4-mini")).toBe("gpt");

    expect(inferProviderIdFromModel("gemini/gemini-2.5-pro")).toBe("gemini");
    expect(inferProviderIdFromModel("gemini-2.5-flash")).toBe("gemini");

    expect(inferProviderIdFromModel("minimax/m2")).toBe("minimax");
    expect(inferProviderIdFromModel("minimax-text-01")).toBe("minimax");
    expect(inferProviderIdFromModel("abab6.5s-chat")).toBe("minimax");

    expect(inferProviderIdFromModel("unknown-custom-model")).toBe("deepseek");
  });

  test("getEnabledProviders prepends unknown active model without mutating MODEL_PROVIDERS", () => {
    const modelsBefore = getEnabledProviderModels().map((m) => m.id);
    const withCustom = getEnabledProviders("deepseek-experimental");
    expect(withCustom[0].models[0]).toEqual({
      id: "deepseek-experimental",
      label: "deepseek-experimental",
      providerId: "deepseek",
      description: "当前环境配置",
      contextWindow: 128_000,
    });

    // Original catalog must remain untouched
    expect(getEnabledProviderModels().map((m) => m.id)).toEqual(modelsBefore);
  });

  test("getEnabledProviders does not duplicate existing models", () => {
    const models = getEnabledProviderModels("deepseek-v4-pro");
    expect(models.filter((m) => m.id === "deepseek-v4-pro")).toHaveLength(1);
  });
});

describe("resolveLlmModel env precedence", () => {
  test("prefers explicit argument > DEFAULT_LLM_MODEL > DEEPSEEK_MODEL > DEFAULT_LLM_MODEL constant", () => {
    delete process.env.DEFAULT_LLM_MODEL;
    delete process.env.DEEPSEEK_MODEL;
    expect(resolveLlmModel()).toBe(DEFAULT_LLM_MODEL);

    process.env.DEEPSEEK_MODEL = "deepseek-from-legacy-env";
    expect(resolveLlmModel()).toBe("deepseek-from-legacy-env");

    process.env.DEFAULT_LLM_MODEL = "deepseek-from-default-env";
    expect(resolveLlmModel()).toBe("deepseek-from-default-env");

    expect(resolveLlmModel("  deepseek-explicit  ")).toBe("deepseek-explicit");
    expect(resolveLlmModel("   ")).toBe("deepseek-from-default-env");
  });
});
