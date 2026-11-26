import {
  type BundledLanguage,
  type Highlighter,
  bundledLanguages,
  createHighlighter,
} from "shiki/bundle/web";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

const SHIKI_THEME = "github-dark" as const;
const MAX_CACHE_ENTRIES = 200;

let highlighterPromise: Promise<Highlighter> | null = null;
const loadingLanguages = new Map<string, Promise<void>>();
const highlightCache = new Map<string, string>();

const LANGUAGE_ALIAS_MAP: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
};

export function normalizeCodeLanguage(rawLang?: string): BundledLanguage | null {
  if (!rawLang) return null;
  const cleaned = rawLang.trim().toLowerCase();
  if (!cleaned || cleaned === "text" || cleaned === "plaintext" || cleaned === "txt") {
    return null;
  }
  const mapped = LANGUAGE_ALIAS_MAP[cleaned] ?? cleaned;
  if (mapped in bundledLanguages) {
    return mapped as BundledLanguage;
  }
  if (cleaned in bundledLanguages) {
    return cleaned as BundledLanguage;
  }
  return null;
}

async function getHighlighterInstance(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: [SHIKI_THEME],
      langs: [],
      // 纯 JS 正则引擎：免 WASM 下载，浏览器初始化极快
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(
  highlighter: Highlighter,
  lang: BundledLanguage
): Promise<void> {
  if (highlighter.getLoadedLanguages().includes(lang)) {
    return;
  }

  let pending = loadingLanguages.get(lang);
  if (!pending) {
    pending = highlighter
      .loadLanguage(lang)
      .catch(() => {
        // 某些小众语法加载失败时静默降级为纯文本
      })
      .finally(() => {
        loadingLanguages.delete(lang);
      });
    loadingLanguages.set(lang, pending);
  }

  await pending;
}

export async function highlightCodeToHtml(
  code: string,
  rawLang?: string
): Promise<string | null> {
  const lang = normalizeCodeLanguage(rawLang);
  if (!lang) return null;

  const cacheKey = `${lang}\0${code}`;
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const highlighter = await getHighlighterInstance();
  await ensureLanguageLoaded(highlighter, lang);

  if (!highlighter.getLoadedLanguages().includes(lang)) {
    return null;
  }

  const html = highlighter.codeToHtml(code, {
    lang,
    theme: SHIKI_THEME,
  });

  if (highlightCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = highlightCache.keys().next().value;
    if (oldestKey !== undefined) {
      highlightCache.delete(oldestKey);
    }
  }
  highlightCache.set(cacheKey, html);

  return html;
}
