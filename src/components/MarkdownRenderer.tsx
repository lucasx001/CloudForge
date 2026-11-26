"use client";

import { marked } from "marked";
import React, { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "@/components/CodeBlock";

const REMARK_PLUGINS = [remarkGfm];

/**
 * 使用极速词法分析器 marked.lexer 将整段 Markdown 切分为顶层块。
 * 流式输出时，前面已完成的段落/表格/代码块字符串完全不变，
 * 配合 React.memo 可实现历史块 0 重新解析、0 重渲染。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];
  const tokens = marked.lexer(markdown);
  const blocks: string[] = [];

  for (const token of tokens) {
    if (token.type === "space") continue;
    if (token.raw) {
      blocks.push(token.raw);
    }
  }

  return blocks.length > 0 ? blocks : [markdown];
}

function extractTextFromChildren(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextFromChildren).join("");
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextFromChildren(node.props.children);
  }
  return "";
}

function createMarkdownComponents(streaming: boolean): Components {
  return {
    pre({ children }) {
      const childArray = React.Children.toArray(children);
      const firstChild = childArray[0];

      if (
        React.isValidElement<{
          className?: string;
          children?: React.ReactNode;
        }>(firstChild)
      ) {
        const className = firstChild.props.className ?? "";
        const langMatch = /language-([^\s]+)/.exec(className);
        const language = langMatch?.[1];
        const rawCode = extractTextFromChildren(firstChild.props.children).replace(
          /\n$/,
          ""
        );

        return (
          <CodeBlock
            code={rawCode}
            language={language}
            streaming={streaming}
          />
        );
      }

      return <pre className="md-code-plain">{children}</pre>;
    },
    code({ className, children, ...props }) {
      return (
        <code className={className ? className : "md-inline-code"} {...props}>
          {children}
        </code>
      );
    },
    a({ href, children, ...props }) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          {...props}
        >
          {children}
        </a>
      );
    },
    table({ children, ...props }) {
      return (
        <div className="md-table-wrap">
          <table {...props}>{children}</table>
        </div>
      );
    },
  };
}

const STATIC_COMPONENTS = createMarkdownComponents(false);
const STREAMING_COMPONENTS = createMarkdownComponents(true);

interface MarkdownBlockProps {
  content: string;
  streaming: boolean;
}

const MemoizedMarkdownBlock = React.memo(
  function MarkdownBlock({ content, streaming }: MarkdownBlockProps) {
    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={streaming ? STREAMING_COMPONENTS : STATIC_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    );
  },
  (prev, next) =>
    prev.content === next.content && prev.streaming === next.streaming
);

interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
}

export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content,
  streaming = false,
}: MarkdownRendererProps) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);

  return (
    <div className="markdown-body">
      {blocks.map((block, index) => {
        const isActiveStreamingBlock = streaming && index === blocks.length - 1;
        return (
          <MemoizedMarkdownBlock
            key={index}
            content={block}
            streaming={isActiveStreamingBlock}
          />
        );
      })}
      {streaming ? <span className="streaming-cursor" /> : null}
    </div>
  );
});
