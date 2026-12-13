export interface ParsedDsmlToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  type: "tool_call";
}

export interface ParsedDsmlResult {
  hasDsml: boolean;
  cleanText: string;
  toolCalls: ParsedDsmlToolCall[];
}

// Match single or repeated fullwidth/ASCII pipes around DSML marker, e.g. ｜DSML｜, ｜｜DSML｜｜, |DSML|, ||DSML||
const DSML_MARKER = "[｜|]+DSML[｜|]+";

const DSML_DETECT_REGEX = new RegExp(`<\\/?${DSML_MARKER}`, "i");

const DSML_WRAPPER_BLOCK_REGEX = new RegExp(
  `<${DSML_MARKER}\\s*(?:function_|tool_)?calls\\b[^>]*>([\\s\\S]*?)<\\/${DSML_MARKER}\\s*(?:function_|tool_)?calls\\s*>`,
  "gi"
);

const DSML_INVOKE_REGEX = new RegExp(
  `<${DSML_MARKER}\\s*invoke\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_MARKER}\\s*invoke\\s*>`,
  "gi"
);

const DSML_PARAMETER_REGEX = new RegExp(
  `<${DSML_MARKER}\\s*parameter\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_MARKER}\\s*parameter\\s*>`,
  "gi"
);

// Catch any truncated/unclosed DSML block starting from an opening DSML tag to end-of-string
const DSML_UNCLOSED_TAIL_REGEX = new RegExp(
  `<${DSML_MARKER}\\s*(?:(?:function_|tool_)?calls|invoke|parameter)\\b[\\s\\S]*$`,
  "gi"
);

// Catch any stray standalone DSML tags
const DSML_STRAY_TAG_REGEX = new RegExp(`<\\/?${DSML_MARKER}[^>]*>`, "gi");

function parseTagAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrString)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? "";
  }
  return attrs;
}

function coerceParameterValue(rawValue: string, isStringAttr?: string): unknown {
  if (isStringAttr?.toLowerCase() === "true") {
    return rawValue;
  }

  const trimmed = rawValue.trim();
  if (isStringAttr?.toLowerCase() === "false") {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  // When string attribute is omitted, try JSON for structured/primitive literals
  if (
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawValue;
    }
  }

  return rawValue;
}

function extractInvokesFromSegment(segment: string): ParsedDsmlToolCall[] {
  const calls: ParsedDsmlToolCall[] = [];
  DSML_INVOKE_REGEX.lastIndex = 0;

  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = DSML_INVOKE_REGEX.exec(segment)) !== null) {
    const invokeAttrs = parseTagAttributes(invokeMatch[1] ?? "");
    const toolName = invokeAttrs.name?.trim();
    if (!toolName) continue;

    const body = invokeMatch[2] ?? "";
    const args: Record<string, unknown> = {};

    DSML_PARAMETER_REGEX.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = DSML_PARAMETER_REGEX.exec(body)) !== null) {
      const paramAttrs = parseTagAttributes(paramMatch[1] ?? "");
      const paramName = paramAttrs.name?.trim();
      if (!paramName) continue;
      args[paramName] = coerceParameterValue(
        paramMatch[2] ?? "",
        paramAttrs.string
      );
    }

    calls.push({
      id: `call_dsml_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name: toolName,
      args,
      type: "tool_call",
    });
  }

  return calls;
}

export function containsDsmlMarkup(text: string): boolean {
  return Boolean(text) && DSML_DETECT_REGEX.test(text);
}

/**
 * 清洗文本中所有 DeepSeek DSML 内部工具调用标记（完整块、独立 invoke 块、未闭合截断尾块及残余标签）。
 */
export function stripDsmlMarkup(text: string): string {
  if (!text || !containsDsmlMarkup(text)) {
    return text;
  }

  return text
    .replace(DSML_WRAPPER_BLOCK_REGEX, "")
    .replace(DSML_INVOKE_REGEX, "")
    .replace(DSML_UNCLOSED_TAIL_REGEX, "")
    .replace(DSML_STRAY_TAG_REGEX, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 解析 DeepSeek 泄漏到纯文本 content 中的 DSML 工具调用块，并返回清洗后的文本与结构化 tool_calls。
 */
export function parseDsmlToolCalls(text: string): ParsedDsmlResult {
  if (!text || !containsDsmlMarkup(text)) {
    return {
      hasDsml: false,
      cleanText: text,
      toolCalls: [],
    };
  }

  const toolCalls: ParsedDsmlToolCall[] = [];

  // 1. 先解析包裹在 <｜DSML｜calls> / <｜DSML｜function_calls> 中的调用
  let remaining = text.replace(DSML_WRAPPER_BLOCK_REGEX, (_full, inner: string) => {
    toolCalls.push(...extractInvokesFromSegment(inner));
    return "";
  });

  // 2. 再解析可能省略外层 calls 容器的裸 <｜DSML｜invoke> 调用
  remaining = remaining.replace(DSML_INVOKE_REGEX, (full) => {
    toolCalls.push(...extractInvokesFromSegment(full));
    return "";
  });

  // 3. 清理残留/未闭合的 DSML 碎片，避免污染用户可见文本与历史消息
  const cleanText = remaining
    .replace(DSML_UNCLOSED_TAIL_REGEX, "")
    .replace(DSML_STRAY_TAG_REGEX, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    hasDsml: true,
    cleanText,
    toolCalls,
  };
}

const STREAM_OPEN_START_REGEX = new RegExp(`^<\\/?${DSML_MARKER}`, "i");
const STREAM_CLOSE_CALLS_REGEX = new RegExp(
  `<\\/${DSML_MARKER}\\s*(?:function_|tool_)?calls\\s*>`,
  "i"
);
const STREAM_CLOSE_INVOKE_REGEX = new RegExp(
  `<\\/${DSML_MARKER}\\s*invoke\\s*>`,
  "i"
);

/**
 * 判断候选前缀是否仍有可能发展成 `<｜DSML｜` / `<｜｜DSML｜｜` / `<|DSML|` 开头的 DSML 标签。
 */
function isPotentialDsmlOpenPrefix(candidate: string): boolean {
  if (!candidate.startsWith("<")) return false;
  let i = 1;
  if (candidate[i] === "/") i += 1;

  // 允许 1~4 个全角或半角竖线
  let pipeCount = 0;
  while (i < candidate.length && (candidate[i] === "｜" || candidate[i] === "|")) {
    pipeCount += 1;
    i += 1;
    if (pipeCount > 4) return false;
  }

  if (i === candidate.length) {
    return true;
  }

  if (pipeCount === 0) {
    return false;
  }

  const rest = candidate.slice(i).toUpperCase();
  const keyword = "DSML";

  if (rest.length <= keyword.length) {
    return keyword.startsWith(rest);
  }

  if (!rest.startsWith(keyword)) {
    return false;
  }

  const afterKeyword = candidate.slice(i + keyword.length);
  return /^[｜|]{0,4}$/.test(afterKeyword);
}

/**
 * 有状态的流式 DSML 过滤器：
 * - 普通文本实时透传（仅当遇到 `<` 且后续字符符合 `<｜DSML｜` 前缀时短暂缓冲几个字符）
 * - 一旦检测到 DSML 起始标签，静默拦截整个工具调用标记块，防止向前端流式推送乱码
 */
export function createDsmlStreamFilter() {
  let pending = "";
  let suppressingMode: "none" | "calls" | "invoke" = "none";
  let suppressedBuffer = "";

  const push = (chunk: string): string => {
    if (!chunk) return "";

    let output = "";
    let data = pending + chunk;
    pending = "";

    while (data.length > 0) {
      if (suppressingMode !== "none") {
        suppressedBuffer += data;
        data = "";

        if (suppressingMode === "calls") {
          const closeMatch = STREAM_CLOSE_CALLS_REGEX.exec(suppressedBuffer);
          if (closeMatch) {
            const afterClose = suppressedBuffer.slice(
              closeMatch.index + closeMatch[0].length
            );
            suppressedBuffer = "";
            suppressingMode = "none";
            data = afterClose;
          }
          continue;
        }

        // Bare invoke mode: wait for closing invoke tag
        const closeInvokeMatch = STREAM_CLOSE_INVOKE_REGEX.exec(suppressedBuffer);
        if (closeInvokeMatch) {
          const afterClose = suppressedBuffer.slice(
            closeInvokeMatch.index + closeInvokeMatch[0].length
          );
          suppressedBuffer = "";
          suppressingMode = "none";
          data = afterClose;
        }
        continue;
      }

      const ltIndex = data.indexOf("<");
      if (ltIndex === -1) {
        output += data;
        break;
      }

      if (ltIndex > 0) {
        output += data.slice(0, ltIndex);
        data = data.slice(ltIndex);
      }

      // Now data starts with "<"
      const openMatch = STREAM_OPEN_START_REGEX.exec(data);
      if (openMatch) {
        const afterMarker = data.slice(openMatch[0].length);
        const tagEndIdx = afterMarker.indexOf(">");
        if (tagEndIdx === -1 && afterMarker.length < 24) {
          pending = data;
          break;
        }

        // 单独出现的闭合 DSML 标签（如残留的 </｜DSML｜calls>）直接丢弃该标签，不进入长抑制态
        if (data.startsWith("</")) {
          data = tagEndIdx >= 0 ? afterMarker.slice(tagEndIdx + 1) : "";
          continue;
        }

        const tagPreview = (
          tagEndIdx >= 0 ? afterMarker.slice(0, tagEndIdx) : afterMarker
        )
          .trim()
          .toLowerCase();

        suppressingMode = tagPreview.startsWith("invoke") ? "invoke" : "calls";
        suppressedBuffer = data;
        data = "";
        continue;
      }

      if (isPotentialDsmlOpenPrefix(data)) {
        pending = data;
        break;
      }

      // Not a DSML tag; emit "<" and continue scanning
      output += "<";
      data = data.slice(1);
    }

    return output;
  };

  const flush = (): string => {
    if (suppressingMode !== "none") {
      suppressedBuffer = "";
      suppressingMode = "none";
      pending = "";
      return "";
    }
    const rest = pending;
    pending = "";
    return containsDsmlMarkup(rest) ? "" : rest;
  };

  const reset = () => {
    pending = "";
    suppressingMode = "none";
    suppressedBuffer = "";
  };

  return { push, flush, reset };
}
