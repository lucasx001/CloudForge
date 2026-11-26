"use client";

import React, { useEffect, useState } from "react";
import { highlightCodeToHtml } from "@/lib/shiki-highlighter";

interface CodeBlockProps {
  code: string;
  language?: string;
  streaming?: boolean;
}

export const CodeBlock = React.memo(function CodeBlock({
  code,
  language,
  streaming = false,
}: CodeBlockProps) {
  const [highlighted, setHighlighted] = useState<{
    code: string;
    language?: string;
    html: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const normalizedDisplayLang = language?.trim().toLowerCase() || "text";

  useEffect(() => {
    if (!code) return;

    let cancelled = false;
    // 流式输出期间做 220ms 防抖，代码块闭合或流结束后立即高亮
    const delayMs = streaming ? 220 : 0;

    const timer = window.setTimeout(() => {
      void highlightCodeToHtml(code, language).then((html) => {
        if (!cancelled && html) {
          setHighlighted({ code, language, html });
        }
      });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, language, streaming]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  }

  const showHighlighted =
    highlighted !== null &&
    highlighted.code === code &&
    highlighted.language === language;

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{normalizedDisplayLang}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={() => void handleCopy()}
        >
          {copied ? "✓ 已复制" : "复制"}
        </button>
      </div>

      {showHighlighted ? (
        <div
          className="md-code-shiki"
          dangerouslySetInnerHTML={{ __html: highlighted.html }}
        />
      ) : (
        <pre className="md-code-plain">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
});
