import { basenamePosix } from "./path-utils";

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/;
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function stripInlineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && value[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(value[i - 1] ?? "")) {
        return value.slice(0, i).trimEnd();
      }
    }
  }
  return value;
}

function unquoteString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return null;
}

function parseInlineArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let braceDepth = 0;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "{") braceDepth++;
      else if (ch === "}" && braceDepth > 0) braceDepth--;
      else if (ch === "," && braceDepth === 0) {
        const cleaned = parseScalar(current);
        if (cleaned !== null && cleaned !== undefined && String(cleaned).trim() !== "") {
          items.push(String(cleaned).trim());
        }
        current = "";
        continue;
      }
    }
    current += ch;
  }

  const last = parseScalar(current);
  if (last !== null && last !== undefined && String(last).trim() !== "") {
    items.push(String(last).trim());
  }
  return items;
}

function parseScalar(raw: string): unknown {
  const withoutComment = stripInlineComment(raw).trim();
  if (withoutComment === "") return "";

  const quoted = unquoteString(withoutComment);
  if (quoted !== null) return quoted;

  const arr = parseInlineArray(withoutComment);
  if (arr !== null) return arr;

  const lower = withoutComment.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (lower === "null" || withoutComment === "~") return null;

  if (NUMBER_RE.test(withoutComment)) {
    const num = Number(withoutComment);
    if (Number.isFinite(num)) return num;
  }

  return withoutComment;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") count++;
    else if (ch === "\t") count += 2;
    else break;
  }
  return count;
}

function parseMultilineBlock(
  lines: string[],
  startIdx: number,
  parentIndent: number,
  indicator: string,
): { value: string; nextIdx: number } {
  const folded = indicator.startsWith(">");
  const chomp = indicator.endsWith("-")
    ? "strip"
    : indicator.endsWith("+")
      ? "keep"
      : "clip";

  const collected: string[] = [];
  let blockIndent: number | null = null;
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      collected.push("");
      i++;
      continue;
    }
    const indent = countLeadingSpaces(line);
    if (indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = indent;
    collected.push(line.slice(Math.min(blockIndent, indent)));
    i++;
  }

  // Trim trailing blank lines for clip/strip
  let trailingEmpty = 0;
  while (
    collected.length > 0 &&
    collected[collected.length - 1] === ""
  ) {
    collected.pop();
    trailingEmpty++;
  }

  let value: string;
  if (folded) {
    const out: string[] = [];
    for (let j = 0; j < collected.length; j++) {
      const curr = collected[j] ?? "";
      const prev = j > 0 ? collected[j - 1] ?? "" : "";
      if (curr === "") {
        out.push("\n");
      } else if (j === 0 || prev === "") {
        out.push(curr);
      } else {
        out.push(` ${curr}`);
      }
    }
    value = out.join("");
  } else {
    value = collected.join("\n");
  }

  if (chomp === "keep" && trailingEmpty > 0) {
    value += "\n".repeat(trailingEmpty);
  }

  return { value, nextIdx: i };
}

/**
 * Zero-dependency YAML frontmatter parser tailored for AGENTS/CLAUDE/SKILL/rules markdown.
 * Handles CRLF/LF, quoted strings, multiline `|`/`>` blocks, `- item` arrays,
 * inline `[a, b]` arrays, booleans, numbers, nulls, and nested mapping blocks (e.g. `metadata:`).
 * Never throws on malformed YAML.
 */
export function parseMarkdownFrontmatter(raw: string): ParsedFrontmatter {
  if (typeof raw !== "string") {
    return { data: {}, body: "" };
  }

  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { data: {}, body: withoutBom };
  }

  if (normalized === "---") {
    return { data: {}, body: "" };
  }

  const rest = normalized.slice(4);
  const lines = rest.split("\n");
  let closeLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "---" || trimmed === "...") {
      closeLineIdx = i;
      break;
    }
  }

  if (closeLineIdx === -1) {
    return { data: {}, body: withoutBom };
  }

  const yamlLines = lines.slice(0, closeLineIdx);
  const body = lines.slice(closeLineIdx + 1).join("\n").replace(/^\n+/, "");
  const data: Record<string, unknown> = {};

  let i = 0;
  while (i < yamlLines.length) {
    const line = yamlLines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const indent = countLeadingSpaces(line);
    if (indent > 0) {
      // Stray indented line outside a recognized block; skip gracefully.
      i++;
      continue;
    }

    const match = FRONTMATTER_KEY_RE.exec(trimmed);
    if (!match) {
      i++;
      continue;
    }

    const key = match[1]!;
    const rawRest = (match[2] ?? "").trim();

    // Multiline scalar block (|, >, |-, >-, |+, >+)
    if (/^[|>][+-]?$/.test(rawRest)) {
      const block = parseMultilineBlock(yamlLines, i + 1, indent, rawRest);
      data[key] = block.value;
      i = block.nextIdx;
      continue;
    }

    // Empty value: may precede a YAML list (`- item`) or nested mapping (`metadata:`)
    if (rawRest === "") {
      let peek = i + 1;
      while (peek < yamlLines.length) {
        const pTrim = (yamlLines[peek] ?? "").trim();
        if (!pTrim || pTrim.startsWith("#")) {
          peek++;
          continue;
        }
        break;
      }

      if (peek >= yamlLines.length) {
        data[key] = null;
        i = peek;
        continue;
      }

      const peekLine = yamlLines[peek] ?? "";
      const peekIndent = countLeadingSpaces(peekLine);
      const peekTrim = peekLine.trim();

      if (peekIndent > indent || peekTrim.startsWith("- ") || peekTrim === "-") {
        if (peekTrim.startsWith("- ") || peekTrim === "-") {
          const arr: unknown[] = [];
          const listIndent = peekIndent;
          let j = peek;
          while (j < yamlLines.length) {
            const l = yamlLines[j] ?? "";
            const lTrim = l.trim();
            if (!lTrim || lTrim.startsWith("#")) {
              j++;
              continue;
            }
            const lIndent = countLeadingSpaces(l);
            if (lIndent < listIndent || (lIndent === indent && !lTrim.startsWith("-"))) {
              break;
            }
            if (lTrim.startsWith("- ")) {
              arr.push(parseScalar(lTrim.slice(2)));
              j++;
            } else if (lTrim === "-") {
              arr.push("");
              j++;
            } else {
              break;
            }
          }
          data[key] = arr;
          i = j;
          continue;
        }

        // Nested object mapping (supports recursive nesting minimally for metadata blocks)
        const obj: Record<string, unknown> = {};
        const nestedIndent = peekIndent;
        let j = peek;
        while (j < yamlLines.length) {
          const l = yamlLines[j] ?? "";
          const lTrim = l.trim();
          if (!lTrim || lTrim.startsWith("#")) {
            j++;
            continue;
          }
          const lIndent = countLeadingSpaces(l);
          if (lIndent <= indent) break;
          if (lIndent < nestedIndent) break;

          const subMatch = FRONTMATTER_KEY_RE.exec(lTrim);
          if (!subMatch) {
            j++;
            continue;
          }
          const subKey = subMatch[1]!;
          const subRest = (subMatch[2] ?? "").trim();
          if (/^[|>][+-]?$/.test(subRest)) {
            const block = parseMultilineBlock(yamlLines, j + 1, lIndent, subRest);
            obj[subKey] = block.value;
            j = block.nextIdx;
            continue;
          }
          if (subRest === "") {
            // Check nested list under nested key
            let k = j + 1;
            while (k < yamlLines.length) {
              const kt = (yamlLines[k] ?? "").trim();
              if (!kt || kt.startsWith("#")) {
                k++;
                continue;
              }
              break;
            }
            if (k < yamlLines.length) {
              const kLine = yamlLines[k] ?? "";
              const kTrim = kLine.trim();
              const kIndent = countLeadingSpaces(kLine);
              if (kIndent > lIndent && kTrim.startsWith("- ")) {
                const subArr: unknown[] = [];
                while (k < yamlLines.length) {
                  const kl = yamlLines[k] ?? "";
                  const klTrim = kl.trim();
                  if (!klTrim || klTrim.startsWith("#")) {
                    k++;
                    continue;
                  }
                  const klIndent = countLeadingSpaces(kl);
                  if (klIndent <= lIndent || !klTrim.startsWith("- ")) break;
                  subArr.push(parseScalar(klTrim.slice(2)));
                  k++;
                }
                obj[subKey] = subArr;
                j = k;
                continue;
              }
            }
            obj[subKey] = null;
            j++;
            continue;
          }
          obj[subKey] = parseScalar(subRest);
          j++;
        }
        data[key] = obj;
        i = j;
        continue;
      }

      data[key] = null;
      i++;
      continue;
    }

    data[key] = parseScalar(rawRest);
    i++;
  }

  return { data, body };
}

function splitCommaRespectingBraces(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      const t = current.trim();
      if (t) parts.push(t);
      current = "";
      continue;
    }
    current += ch;
  }
  const last = current.trim();
  if (last) parts.push(last);
  return parts;
}

/**
 * Normalize a frontmatter `paths` / `globs` field into a clean string array.
 * Handles arrays and comma-separated strings (preserving `{a,b}` brace groups).
 */
export function normalizeGlobList(raw: unknown): string[] {
  if (!raw) return [];
  const out: string[] = [];

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const t = item.trim();
        if (t) out.push(t);
      }
    }
    return out;
  }

  if (typeof raw === "string") {
    for (const part of splitCommaRespectingBraces(raw)) {
      if (part) out.push(part);
    }
  }
  return out;
}

const MAX_BRACE_EXPANSIONS = 64;

function expandBraces(pattern: string): string[] {
  const results: string[] = [];
  const queue: string[] = [pattern];

  while (queue.length > 0 && results.length < MAX_BRACE_EXPANSIONS) {
    const current = queue.shift()!;
    // Find innermost balanced { ... }
    let openIdx = -1;
    let closeIdx = -1;
    for (let i = 0; i < current.length; i++) {
      if (current[i] === "{") {
        openIdx = i;
      } else if (current[i] === "}" && openIdx !== -1) {
        closeIdx = i;
        break;
      }
    }
    if (openIdx === -1 || closeIdx === -1) {
      results.push(current);
      continue;
    }
    const prefix = current.slice(0, openIdx);
    const body = current.slice(openIdx + 1, closeIdx);
    const suffix = current.slice(closeIdx + 1);
    const options = body.split(",");
    for (const opt of options) {
      if (queue.length + results.length >= MAX_BRACE_EXPANSIONS) break;
      queue.push(`${prefix}${opt}${suffix}`);
    }
  }

  return results.length > 0 ? results : [pattern];
}

function globToRegExp(glob: string): RegExp {
  let regex = "^";
  let i = 0;
  const len = glob.length;

  while (i < len) {
    const ch = glob[i]!;

    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // Handle `**/`
        if (glob[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        // Handle `/**` at end or before anything else
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i++;
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i++;
      continue;
    }

    if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close !== -1) {
        let content = glob.slice(i + 1, close);
        if (content.startsWith("!") || content.startsWith("^")) {
          content = "^" + content.slice(1);
        }
        regex += `[${content}]`;
        i = close + 1;
        continue;
      }
    }

    if (ch === "/") {
      // Handle `/**/` collapsing to zero or more directory segments
      if (glob.slice(i, i + 4) === "/**/") {
        regex += "/(?:.*/)?";
        i += 4;
        continue;
      }
      if (glob.slice(i) === "/**") {
        regex += "(?:/.*)?";
        i += 3;
        continue;
      }
      regex += "/";
      i++;
      continue;
    }

    // Escape regex special characters
    if (/[.+^${}()|\\]/.test(ch)) {
      regex += "\\" + ch;
    } else {
      regex += ch;
    }
    i++;
  }

  regex += "$";
  return new RegExp(regex);
}

/**
 * Match a repository-relative POSIX path against a glob pattern.
 * Supports `**`, `*`, `?`, `{a,b}` brace expansion, and leading `./` stripping.
 * Patterns without a `/` match the basename at any depth (e.g. `*.tsx`).
 */
export function matchRepoGlob(filePath: string, pattern: string): boolean {
  const normFile = filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const normPattern = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normFile || !normPattern) return false;

  const base = basenamePosix(normFile);
  const expanded = expandBraces(normPattern);

  for (const variant of expanded) {
    const target = variant.includes("/") ? normFile : base;
    try {
      if (globToRegExp(variant).test(target)) {
        return true;
      }
    } catch {
      // Ignore malformed pattern gracefully
    }
  }
  return false;
}
