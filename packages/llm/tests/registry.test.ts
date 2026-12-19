import { afterEach, describe, expect, test } from "bun:test";
import { deepSeekProvider } from "../src/providers/deepseek";
import {
  cleanTextAcrossProviders,
  getAllLlmSecrets,
  getLlmProvider,
  getRegisteredLlmProviders,
  registerLlmProvider,
  resolveLlmTarget,
} from "../src/registry";
import type { LlmProvider } from "../src/types";

function createStubProvider(
  id: LlmProvider["id"],
  overrides: Partial<LlmProvider> = {}
): LlmProvider {
  return {
    id,
    assertConfigured() {},
    getSecretsForRedaction() {
      return [];
    },
    async invoke() {
      throw new Error("not implemented");
    },
    createStreamParser() {
      return {
        pushChunk() {
          return { textDelta: "", reasoningDelta: "", usage: null };
        },
        flush() {
          return { textDelta: "", reasoningDelta: "" };
        },
        reset() {},
      };
    },
    cleanMessageText(rawText) {
      return rawText;
    },
    extractMessageUsage() {
      return null;
    },
    extractMessageTiming() {
      return null;
    },
    ...overrides,
  };
}

const ORIGINAL_DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY;

afterEach(() => {
  // Always restore built-in deepSeekProvider in case a test overrides it
  registerLlmProvider(deepSeekProvider);
  if (ORIGINAL_DEEPSEEK_KEY === undefined) {
    delete process.env.DEEPSEEK_API_KEY;
  } else {
    process.env.DEEPSEEK_API_KEY = ORIGINAL_DEEPSEEK_KEY;
  }
});

describe("registry", () => {
  test("resolves default deepseek target out of the box", () => {
    const target = resolveLlmTarget("deepseek-v4-pro");
    expect(target.providerId).toBe("deepseek");
    expect(target.modelId).toBe("deepseek-v4-pro");
    expect(target.provider).toBe(deepSeekProvider);
    expect(getLlmProvider("deepseek")).toBe(deepSeekProvider);
    expect(getRegisteredLlmProviders()).toContain(deepSeekProvider);
  });

  test("throws a clear error for unregistered provider model", () => {
    expect(() => resolveLlmTarget("gemini-2.5-pro")).toThrow(/gemini/);
  });

  test("registerLlmProvider allows registering and resolving a custom provider", () => {
    const stub = createStubProvider("gpt", {
      getSecretsForRedaction: () => ["sk-stub-gpt"],
      cleanMessageText: (text) => text.replaceAll("[GPT_TAG]", ""),
    });
    registerLlmProvider(stub);

    const target = resolveLlmTarget("gpt-4.1");
    expect(target.providerId).toBe("gpt");
    expect(target.provider).toBe(stub);
    expect(getLlmProvider("gpt")).toBe(stub);
  });

  test("getAllLlmSecrets aggregates secrets across all registered providers", () => {
    const stub = createStubProvider("gpt", {
      getSecretsForRedaction: () => ["sk-stub-gpt"],
    });
    registerLlmProvider(stub);

    process.env.DEEPSEEK_API_KEY = "sk-ds-test";
    const secrets = getAllLlmSecrets();
    expect(secrets).toContain("sk-ds-test");
    expect(secrets).toContain("sk-stub-gpt");
  });

  test("cleanTextAcrossProviders chains cleanup across registered providers", () => {
    const stub = createStubProvider("gpt", {
      cleanMessageText: (text) => text.replaceAll("[GPT_TAG]", ""),
    });
    registerLlmProvider(stub);

    const dsmlRaw =
      'Hello [GPT_TAG]<｜DSML｜calls><｜DSML｜invoke name="read_file"></｜DSML｜invoke></｜DSML｜calls> World';
    expect(cleanTextAcrossProviders(dsmlRaw)).toBe("Hello  World");
    expect(cleanTextAcrossProviders("")).toBe("");
  });
});
