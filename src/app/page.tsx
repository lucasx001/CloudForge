"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DiffViewer } from "@/components/DiffViewer";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type {
  PublishInterruptPayload,
  RequestedMode,
  ResolvedMode,
} from "@/lib/unified-agent/graph";

interface SlashCommandOption {
  mode: RequestedMode;
  command: string;
  aliases: string[];
  label: string;
  badge: string;
  description: string;
}

const SLASH_COMMANDS: SlashCommandOption[] = [
  {
    mode: "auto",
    command: "/auto",
    aliases: ["auto", "自动", "智能"],
    label: "/auto · 智能路由",
    badge: "Auto Router",
    description: "同一会话内自动判断：纯技术问答走聊天、规划需求走计划、改代码走云端沙箱",
  },
  {
    mode: "code",
    command: "/code",
    aliases: ["code", "编码", "云端"],
    label: "/code · 云端编码",
    badge: "E2B Sandbox",
    description: "强制走云端编码分支：拉取/复用沙箱仓库、调用工具改代码、验证并生成 Diff/PR",
  },
  {
    mode: "chat",
    command: "/chat",
    aliases: ["chat", "对话", "聊天"],
    label: "/chat · 纯对话",
    badge: "SSE Chat",
    description: "强制走多轮 SSE 对话分支（共享同一会话上下文，不启动云端沙箱）",
  },
  {
    mode: "plan",
    command: "/plan",
    aliases: ["plan", "计划", "规划"],
    label: "/plan · 计划求解",
    badge: "Plan & Solve",
    description: "拆解步骤、逐步流式求解并汇总方案，完成后结果自动写入同一会话上下文",
  },
];

interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

interface AuthMeResponse {
  configured: boolean;
  dbConfigured: boolean;
  missingVars: string[];
  appUrl: string;
  callbackUrl: string;
  webhookUrl: string;
  appSlug: string | null;
  installUrl: string | null;
  user: {
    id: string;
    githubUserId: number;
    login: string;
    name: string | null;
    avatarUrl: string | null;
    email: string | null;
  } | null;
  installations: Array<{
    installationId: number;
    accountLogin: string;
    accountType: string;
    accountAvatarUrl: string | null;
    repositorySelection: string;
  }>;
}

interface RecentTaskItem {
  id: string;
  repoFullName: string;
  baseBranch: string | null;
  workBranch: string | null;
  taskPrompt: string;
  status: string;
  prUrl: string | null;
  prNumber: number | null;
  createdAt: number;
}

interface PlanStepItem {
  title: string;
  status: "pending" | "running" | "done";
  output: string;
  reasoning?: string;
}

type UnifiedTimelineItem =
  | {
      id: string;
      kind: "user";
      content: string;
      mode: RequestedMode;
      resolvedMode?: ResolvedMode;
    }
  | {
      id: string;
      kind: "status";
      phase: string;
      message: string;
    }
  | {
      id: string;
      kind: "tool";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
      status: "running" | "done" | "error";
      output?: string;
      durationMs?: number;
    }
  | {
      id: string;
      kind: "assistant";
      content: string;
      reasoning?: string;
      streaming?: boolean;
      error?: boolean;
      model?: string;
      usage?: UsageInfo;
    }
  | {
      id: string;
      kind: "plan";
      objective: string;
      model: string;
      phase:
        | "planning"
        | "solving"
        | "synthesizing"
        | "done"
        | "error"
        | "stopped";
      steps: PlanStepItem[];
      finalResponse: string;
      finalReasoning?: string;
      errorMessage?: string;
    }
  | {
      id: string;
      kind: "pr";
      prUrl: string;
      prNumber: number;
      workBranch: string;
    }
  | {
      id: string;
      kind: "error";
      message: string;
    };

interface SandboxMeta {
  sandboxId: string;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
}

interface FrameBatcher {
  schedule: () => void;
  flushNow: () => void;
  cancel: () => void;
}

function createFrameBatcher(onFlush: () => void): FrameBatcher {
  let rafId: number | null = null;

  const cancel = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const flushNow = () => {
    cancel();
    onFlush();
  };

  const schedule = () => {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      onFlush();
    });
  };

  return { schedule, flushNow, cancel };
}

const DEFAULT_REPO_URL = "https://github.com/lucasx001/CloudForge";
const DEFAULT_MODEL_LABEL = "deepseek-1017-flash";

const QUICK_EXAMPLES: Array<{
  mode: RequestedMode;
  label: string;
  prompt: string;
}> = [
  {
    mode: "chat",
    label: "💬 先聊聊架构（同一会话可继续让它改代码）",
    prompt: "用表格对比 SSE 和 WebSocket，并说明为什么云端 Code Agent 适合用 LangGraph",
  },
  {
    mode: "plan",
    label: "🗺️ 计划求解（结果自动进入同一会话记忆）",
    prompt: "为这个 Next.js + LangGraph 项目规划一套单元测试与 CI 方案",
  },
  {
    mode: "code",
    label: "☁️ 直接云端改代码（拉取仓库 → 修改 → Diff/PR）",
    prompt:
      "阅读 README.md 和 package.json，在 README.md 末尾补充一个「架构亮点」小节总结项目核心能力",
  },
];

function parseSseFrames(
  buffer: string
): { frames: Array<{ event: string; data: string }>; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: Array<{ event: string; data: string }> = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = "message";
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join("\n") });
    }
  }

  return { frames, rest };
}

function parseSlashCommand(
  raw: string,
  fallbackMode: RequestedMode
): { mode: RequestedMode; content: string } {
  const trimmed = raw.trim();
  const autoMatch = trimmed.match(/^\/(?:auto|自动|智能)(?:\s+([\s\S]*))?$/i);
  if (autoMatch) return { mode: "auto", content: (autoMatch[1] ?? "").trim() };

  const codeMatch = trimmed.match(/^\/(?:code|编码|云端)(?:\s+([\s\S]*))?$/i);
  if (codeMatch) return { mode: "code", content: (codeMatch[1] ?? "").trim() };

  const chatMatch = trimmed.match(/^\/(?:chat|对话|聊天)(?:\s+([\s\S]*))?$/i);
  if (chatMatch) return { mode: "chat", content: (chatMatch[1] ?? "").trim() };

  const planMatch = trimmed.match(/^\/(?:plan|计划|规划)(?:\s+([\s\S]*))?$/i);
  if (planMatch) return { mode: "plan", content: (planMatch[1] ?? "").trim() };

  return { mode: fallbackMode, content: trimmed };
}

async function consumeSseStream(
  res: Response,
  onFrame: (event: string, payload: Record<string, unknown>) => void
) {
  if (!res.ok) {
    let errorMsg = `请求失败 (${res.status})`;
    try {
      const errJson = (await res.json()) as { error?: string };
      if (errJson.error) errorMsg = errJson.error;
    } catch {
      // 保留状态码提示
    }
    throw new Error(errorMsg);
  }

  if (!res.body) {
    throw new Error("浏览器不支持响应流读取");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatch = (event: string, rawData: string) => {
    try {
      const payload = JSON.parse(rawData) as Record<string, unknown>;
      onFrame(event, payload);
    } catch {
      // 忽略非法 JSON
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const { frames, rest } = parseSseFrames(buffer);
    buffer = rest;
    for (const frame of frames) {
      dispatch(frame.event, frame.data);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    const { frames } = parseSseFrames(`${buffer}\n\n`);
    for (const frame of frames) {
      dispatch(frame.event, frame.data);
    }
  }
}

function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  if (name === "read_file" && typeof args.path === "string") {
    const range =
      args.startLine || args.endLine
        ? ` (L${args.startLine ?? 1}-${args.endLine ?? "end"})`
        : "";
    return `${args.path}${range}`;
  }
  if (name === "edit_file" && typeof args.path === "string") return args.path;
  if (name === "write_file" && typeof args.path === "string") return args.path;
  if (name === "search_code" && typeof args.query === "string") {
    return `"${args.query}"`;
  }
  if (name === "run_command" && typeof args.command === "string") {
    return args.command;
  }
  if (name === "list_files") {
    return typeof args.directory === "string" ? args.directory : ".";
  }
  const serialized = JSON.stringify(args);
  return serialized === "{}" ? "" : serialized.slice(0, 120);
}

const TOOL_ICON_MAP: Record<string, string> = {
  list_files: "📁",
  search_code: "🔍",
  read_file: "📄",
  edit_file: "✏️",
  write_file: "📝",
  run_command: "💻",
  git_diff: "🌿",
};

interface TimelineRowProps {
  item: UnifiedTimelineItem;
  busy: boolean;
  onExecutePlanAsCode: (objective: string) => void;
}

const TimelineRow = React.memo(function TimelineRow({
  item,
  busy,
  onExecutePlanAsCode,
}: TimelineRowProps) {
  if (item.kind === "user") {
    const displayMode = item.resolvedMode ?? item.mode;
    const badgeText =
      displayMode === "code"
        ? "☁️ 云端编码"
        : displayMode === "plan"
          ? "🗺️ 计划求解"
          : displayMode === "chat"
            ? "💬 纯对话"
            : "🤖 智能路由中...";
    const badgeColor =
      displayMode === "code"
        ? { bg: "rgba(59,130,246,0.16)", border: "#3b82f6", text: "#93c5fd" }
        : displayMode === "plan"
          ? { bg: "#1e1b4b", border: "#6366f1", text: "#c7d2fe" }
          : { bg: "rgba(16,185,129,0.14)", border: "#10b981", text: "#6ee7b7" };

    return (
      <div
        style={{
          alignSelf: "flex-end",
          maxWidth: "88%",
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: 4,
        }}
      >
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            padding: "2px 8px",
            borderRadius: 999,
            background: badgeColor.bg,
            border: `1px solid ${badgeColor.border}`,
            color: badgeColor.text,
          }}
        >
          {badgeText}
        </span>
        <div
          style={{
            padding: "10px 14px",
            borderRadius: 10,
            lineHeight: 1.6,
            fontSize: 14,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            background: "var(--primary)",
            color: "#fff",
          }}
        >
          {item.content}
        </div>
      </div>
    );
  }

  if (item.kind === "status") {
    return (
      <div
        style={{
          fontSize: 12,
          color: "#93c5fd",
          background: "var(--panel-subtle)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          padding: "7px 10px",
        }}
      >
        {item.message}
      </div>
    );
  }

  if (item.kind === "tool") {
    const icon = TOOL_ICON_MAP[item.name] ?? "🔧";
    const argSummary = summarizeToolArgs(item.name, item.args);
    const statusBadge =
      item.status === "running"
        ? "执行中..."
        : item.status === "error"
          ? `异常 (${item.durationMs ?? 0}ms)`
          : `完成 (${item.durationMs ?? 0}ms)`;

    return (
      <details
        open={item.status === "running" || item.status === "error"}
        style={{
          border:
            item.status === "error"
              ? "1px solid var(--error-border)"
              : item.status === "running"
                ? "1px solid var(--primary)"
                : "1px solid var(--border)",
          borderRadius: 9,
          background: "var(--bg)",
          overflow: "hidden",
        }}
      >
        <summary
          style={{
            cursor: "pointer",
            padding: "8px 12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            fontSize: 12,
            userSelect: "none",
          }}
        >
          <span
            style={{
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              color: "#e2e8f0",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {icon} #{item.step} <strong>{item.name}</strong>{" "}
            <span style={{ color: "var(--muted)" }}>{argSummary}</span>
          </span>
          <span
            style={{
              flexShrink: 0,
              color:
                item.status === "error"
                  ? "#fca5a5"
                  : item.status === "running"
                    ? "#60a5fa"
                    : "#6ee7b7",
            }}
          >
            {statusBadge}
          </span>
        </summary>

        <div
          style={{
            borderTop: "1px solid var(--border)",
            padding: "8px 12px",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: 12,
            color: "#cbd5e1",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 260,
            overflowY: "auto",
            background: "#0b1220",
          }}
        >
          {item.output || (
            <span style={{ color: "var(--muted)" }}>正在云端沙箱执行...</span>
          )}
        </div>
      </details>
    );
  }

  if (item.kind === "assistant") {
    return (
      <div
        style={{
          alignSelf: "flex-start",
          width: "100%",
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {item.reasoning ? (
          <details
            open={item.streaming}
            style={{
              padding: "6px 10px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--panel-subtle)",
              fontSize: 12,
              color: "var(--muted)",
            }}
          >
            <summary style={{ cursor: "pointer", fontWeight: 600 }}>
              思考过程 ({item.model ?? DEFAULT_MODEL_LABEL})
            </summary>
            <div
              style={{
                marginTop: 6,
                whiteSpace: "pre-wrap",
                lineHeight: 1.5,
              }}
            >
              {item.reasoning}
            </div>
          </details>
        ) : null}

        <div
          style={{
            padding: "12px 14px",
            borderRadius: 10,
            border: item.error
              ? "1px solid var(--error-border)"
              : "1px solid var(--border)",
            background: item.error ? "var(--error-bg)" : "var(--bg)",
            overflowX: "auto",
          }}
        >
          {item.content ? (
            <MarkdownRenderer
              content={item.content}
              streaming={item.streaming}
            />
          ) : item.streaming ? (
            <div style={{ fontSize: 13, color: "var(--muted)" }}>
              思考中...
              <span className="streaming-cursor" />
            </div>
          ) : null}
        </div>

        {item.usage ? (
          <div
            style={{
              fontSize: 11,
              color: "var(--muted)",
              paddingLeft: 4,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            }}
          >
            {item.model ?? DEFAULT_MODEL_LABEL} · tokens:{" "}
            {item.usage.inputTokens} in / {item.usage.outputTokens} out (
            {item.usage.totalTokens} total)
          </div>
        ) : null}
      </div>
    );
  }

  if (item.kind === "plan") {
    const doneCount = item.steps.filter((s) => s.status === "done").length;
    const phaseLabel =
      item.phase === "planning"
        ? "🧭 正在拆解执行计划..."
        : item.phase === "solving"
          ? `⚡ 正在逐步求解 (${doneCount}/${item.steps.length})...`
          : item.phase === "synthesizing"
            ? "📝 正在汇总最终方案..."
            : item.phase === "done"
              ? `✅ Plan & Solve 已完成 (${item.steps.length} 步)`
              : item.phase === "stopped"
                ? "⏹️ 已手动停止"
                : "❌ 执行失败";

    return (
      <div
        style={{
          width: "100%",
          background: "var(--bg)",
          border:
            item.phase === "error"
              ? "1px solid var(--error-border)"
              : "1px solid #4f46e5",
          borderRadius: 12,
          padding: "14px 16px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ fontWeight: 600, fontSize: 13, color: "#c7d2fe" }}>
            🗺️ Plan &amp; Solve · {item.model}
          </div>
          <span
            style={{
              fontSize: 11,
              color:
                item.phase === "done"
                  ? "#6ee7b7"
                  : item.phase === "error"
                    ? "#fca5a5"
                    : "#a5b4fc",
              background: "var(--panel-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 999,
              padding: "2px 9px",
            }}
          >
            {phaseLabel}
          </span>
        </div>

        {item.steps.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {item.steps.map((step, idx) => {
              const icon =
                step.status === "done"
                  ? "✅"
                  : step.status === "running"
                    ? "⚡"
                    : "⏳";
              return (
                <details
                  key={`${item.id}-step-${idx}`}
                  open={step.status === "running"}
                  style={{
                    background: "var(--panel-subtle)",
                    border:
                      step.status === "running"
                        ? "1px solid var(--primary)"
                        : "1px solid var(--border)",
                    borderRadius: 8,
                    padding: "8px 12px",
                  }}
                >
                  <summary
                    style={{
                      cursor: "pointer",
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--text)",
                      userSelect: "none",
                    }}
                  >
                    {icon} 步骤 {idx + 1}：{step.title}
                  </summary>
                  {step.reasoning ? (
                    <div
                      style={{
                        marginTop: 8,
                        padding: "6px 10px",
                        borderRadius: 6,
                        background: "var(--bg)",
                        fontSize: 12,
                        color: "var(--muted)",
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      思考：{step.reasoning}
                    </div>
                  ) : null}
                  <div style={{ marginTop: 8 }}>
                    {step.output ? (
                      <MarkdownRenderer
                        content={step.output}
                        streaming={step.status === "running"}
                      />
                    ) : step.status === "running" ? (
                      <span style={{ fontSize: 13, color: "var(--muted)" }}>
                        正在求解中...
                        <span className="streaming-cursor" />
                      </span>
                    ) : (
                      <span style={{ fontSize: 13, color: "var(--muted)" }}>
                        等待执行
                      </span>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        ) : item.phase === "planning" ? (
          <div style={{ fontSize: 13, color: "var(--muted)" }}>
            正在分析目标「{item.objective}」并拆解执行步骤
            <span className="streaming-cursor" />
          </div>
        ) : null}

        {item.finalResponse || item.phase === "synthesizing" ? (
          <div
            style={{
              borderTop: "1px solid var(--border)",
              paddingTop: 10,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600, color: "#93c5fd" }}>
              📋 最终综合方案
            </div>
            {item.finalResponse ? (
              <MarkdownRenderer
                content={item.finalResponse}
                streaming={item.phase === "synthesizing"}
              />
            ) : (
              <span style={{ fontSize: 13, color: "var(--muted)" }}>
                正在整合各步骤结论...
                <span className="streaming-cursor" />
              </span>
            )}

            {item.phase === "done" && item.finalResponse ? (
              <div style={{ marginTop: 4 }}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onExecutePlanAsCode(item.objective)}
                  style={{
                    cursor: busy ? "not-allowed" : "pointer",
                    opacity: busy ? 0.5 : 1,
                    border: "1px solid var(--primary)",
                    background: "rgba(59, 130, 246, 0.16)",
                    color: "#93c5fd",
                    borderRadius: 8,
                    padding: "6px 12px",
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  ☁️ 按此方案在当前会话启动云端编码
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {item.errorMessage ? (
          <div
            style={{
              padding: "8px 12px",
              borderRadius: 8,
              background: "var(--error-bg)",
              border: "1px solid var(--error-border)",
              color: "#fecaca",
              fontSize: 13,
            }}
          >
            错误：{item.errorMessage}
          </div>
        ) : null}
      </div>
    );
  }

  if (item.kind === "pr") {
    return (
      <div
        style={{
          padding: "12px 14px",
          borderRadius: 10,
          border: "1px solid var(--approve)",
          background: "rgba(16, 185, 129, 0.12)",
          fontSize: 13,
          lineHeight: 1.6,
        }}
      >
        <div style={{ fontWeight: 600, color: "#6ee7b7" }}>
          🎉 Pull Request #{item.prNumber} 已创建！
        </div>
        <div>分支：{item.workBranch}</div>
        <a
          href={item.prUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "#93c5fd", wordBreak: "break-all" }}
        >
          {item.prUrl}
        </a>
      </div>
    );
  }

  return (
    <div
      style={{
        padding: "10px 12px",
        borderRadius: 10,
        border: "1px solid var(--error-border)",
        background: "var(--error-bg)",
        color: "#fecaca",
        fontSize: 13,
        whiteSpace: "pre-wrap",
      }}
    >
      错误：{item.message}
    </div>
  );
});

export default function UnifiedCodexWorkbenchPage() {
  const [authState, setAuthState] = useState<AuthMeResponse | null>(null);
  const [authNotice, setAuthNotice] = useState<{
    kind: "error" | "success";
    text: string;
  } | null>(null);
  const [showSetupGuide, setShowSetupGuide] = useState(false);

  const [authorizedRepos, setAuthorizedRepos] = useState<AuthorizedRepository[]>(
    []
  );
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [recentTasks, setRecentTasks] = useState<RecentTaskItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);

  const [workMode, setWorkMode] = useState<RequestedMode>("auto");
  const [repoUrl, setRepoUrl] = useState(DEFAULT_REPO_URL);
  const [baseBranch, setBaseBranch] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [showPatFallback, setShowPatFallback] = useState(false);
  const [activeModel, setActiveModel] = useState(DEFAULT_MODEL_LABEL);
  const [inputText, setInputText] = useState("");
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);

  // 统一单会话 threadId：chat / plan / code 共享同一个 LangGraph StateGraph 与上下文！
  const [threadId, setThreadId] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<string | null>(null);
  const [sandboxMeta, setSandboxMeta] = useState<SandboxMeta | null>(null);
  const [phaseBanner, setPhaseBanner] = useState<string>(
    "准备就绪：同一会话内支持 🤖 智能路由、💬 纯对话、🗺️ 计划求解与 ☁️ 云端改代码"
  );
  const [running, setRunning] = useState(false);
  const [activeBranch, setActiveBranch] = useState<ResolvedMode | null>(null);

  const [timeline, setTimeline] = useState<UnifiedTimelineItem[]>([]);
  const [changedFiles, setChangedFiles] = useState<ChangedFileEntry[]>([]);
  const [diffText, setDiffText] = useState("");
  const [pendingInterrupt, setPendingInterrupt] =
    useState<PublishInterruptPayload | null>(null);

  const [prTitle, setPrTitle] = useState("");
  const [reviseFeedback, setReviseFeedback] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const activeBatcherRef = useRef<FrameBatcher | null>(null);
  const timelineEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const loadAuthorizedRepos = useCallback(async () => {
    setLoadingRepos(true);
    try {
      const res = await fetch("/api/github/repos");
      if (!res.ok) return;
      const data = (await res.json()) as {
        repositories?: AuthorizedRepository[];
      };
      const repos = data.repositories ?? [];
      setAuthorizedRepos(repos);
      if (repos.length > 0) {
        setRepoUrl((current) =>
          current === DEFAULT_REPO_URL ? repos[0].htmlUrl : current
        );
      }
    } finally {
      setLoadingRepos(false);
    }
  }, []);

  const loadRecentTasks = useCallback(async () => {
    try {
      const res = await fetch("/api/agent/tasks");
      if (!res.ok) return;
      const data = (await res.json()) as { tasks?: RecentTaskItem[] };
      setRecentTasks(data.tasks ?? []);
    } catch {
      // 忽略拉取历史失败
    }
  }, []);

  const loadAuthState = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me");
      if (!res.ok) return;
      const data = (await res.json()) as AuthMeResponse;
      setAuthState(data);
      if (data.user) {
        void loadAuthorizedRepos();
      } else {
        setAuthorizedRepos([]);
      }
      void loadRecentTasks();
    } catch {
      // 忽略网络错误
    }
  }, [loadAuthorizedRepos, loadRecentTasks]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get("auth_error");
    const installed = params.get("github_installed");
    if (err) {
      setAuthNotice({ kind: "error", text: err });
      window.history.replaceState({}, "", "/");
    } else if (installed) {
      setAuthNotice({
        kind: "success",
        text: "GitHub App 仓库授权已更新，仓库列表已自动同步。",
      });
      window.history.replaceState({}, "", "/");
    }
    void loadAuthState();
  }, [loadAuthState]);

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [timeline]);

  useEffect(() => {
    return () => {
      activeBatcherRef.current?.cancel();
      abortRef.current?.abort();
    };
  }, []);

  const slashQueryMatch = useMemo(() => {
    if (slashDismissed || running) return null;
    const match = inputText.match(/^\/([^\s]*)$/);
    return match ? match[1].toLowerCase() : null;
  }, [inputText, slashDismissed, running]);

  const filteredCommands = useMemo(() => {
    if (slashQueryMatch === null) return [];
    if (!slashQueryMatch) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.mode.includes(slashQueryMatch) ||
        cmd.aliases.some((a) => a.toLowerCase().includes(slashQueryMatch)) ||
        cmd.label.toLowerCase().includes(slashQueryMatch)
    );
  }, [slashQueryMatch]);

  const showSlashMenu = filteredCommands.length > 0;

  useEffect(() => {
    setSelectedSlashIndex(0);
  }, [slashQueryMatch]);

  function selectSlashCommand(option: SlashCommandOption) {
    setWorkMode(option.mode);
    setInputText(`${option.command} `);
    setSlashDismissed(false);
    textareaRef.current?.focus();
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    setAuthNotice(null);
    setAuthorizedRepos([]);
    await loadAuthState();
  }

  /**
   * 统一流式执行器：同时承接 `/api/agent/stream`（chat / plan / code）和 `/api/agent/resume`
   */
  const streamUnifiedEndpoint = useCallback(
    async (
      url: string,
      body: Record<string, unknown>,
      opts?: { userItemId?: string; objective?: string }
    ) => {
      setRunning(true);
      const controller = new AbortController();
      abortRef.current = controller;

      let currentAssistantId: string | null = null;
      let currentPlanId: string | null = null;
      let currentModelLabel = activeModel;

      // rAF 统一增量缓冲（覆盖 chat/code 文本与 plan 步骤/总结文本）
      let pendingToken = "";
      let pendingReasoning = "";
      const pendingStepOutputs = new Map<number, string>();
      const pendingStepReasonings = new Map<number, string>();
      let pendingFinal = "";
      let pendingFinalReasoning = "";

      const flushDeltas = () => {
        const hasAssistantDelta = Boolean(pendingToken || pendingReasoning);
        const hasPlanDelta = Boolean(
          pendingStepOutputs.size > 0 ||
            pendingStepReasonings.size > 0 ||
            pendingFinal ||
            pendingFinalReasoning
        );
        if (!hasAssistantDelta && !hasPlanDelta) return;

        const tokenDelta = pendingToken;
        const reasoningDelta = pendingReasoning;
        const stepOuts = new Map(pendingStepOutputs);
        const stepReas = new Map(pendingStepReasonings);
        const finalDelta = pendingFinal;
        const finalReasDelta = pendingFinalReasoning;

        pendingToken = "";
        pendingReasoning = "";
        pendingStepOutputs.clear();
        pendingStepReasonings.clear();
        pendingFinal = "";
        pendingFinalReasoning = "";

        if (hasAssistantDelta) {
          if (!currentAssistantId) {
            currentAssistantId = crypto.randomUUID();
            const createdId = currentAssistantId;
            setTimeline((prev) => [
              ...prev,
              {
                id: createdId,
                kind: "assistant",
                content: tokenDelta,
                reasoning: reasoningDelta,
                streaming: true,
                model: currentModelLabel,
              },
            ]);
          } else {
            const targetId = currentAssistantId;
            setTimeline((prev) =>
              prev.map((item) =>
                item.id === targetId && item.kind === "assistant"
                  ? {
                      ...item,
                      content: item.content + tokenDelta,
                      reasoning: (item.reasoning ?? "") + reasoningDelta,
                    }
                  : item
              )
            );
          }
        }

        if (hasPlanDelta && currentPlanId) {
          const planId = currentPlanId;
          setTimeline((prev) =>
            prev.map((item) => {
              if (item.id !== planId || item.kind !== "plan") return item;
              const nextSteps =
                stepOuts.size > 0 || stepReas.size > 0
                  ? item.steps.map((s, i) => {
                      const out = stepOuts.get(i) ?? "";
                      const reas = stepReas.get(i) ?? "";
                      if (!out && !reas) return s;
                      return {
                        ...s,
                        output: s.output + out,
                        reasoning: (s.reasoning ?? "") + reas,
                      };
                    })
                  : item.steps;

              return {
                ...item,
                phase:
                  finalDelta || finalReasDelta ? "synthesizing" : item.phase,
                steps: nextSteps,
                finalResponse: item.finalResponse + finalDelta,
                finalReasoning: (item.finalReasoning ?? "") + finalReasDelta,
              };
            })
          );
        }
      };

      const batcher = createFrameBatcher(flushDeltas);
      activeBatcherRef.current = batcher;

      const closeCurrentAssistant = (usage?: UsageInfo) => {
        batcher.flushNow();
        if (!currentAssistantId) return;
        const targetId = currentAssistantId;
        currentAssistantId = null;
        setTimeline((prev) =>
          prev.map((item) =>
            item.id === targetId && item.kind === "assistant"
              ? {
                  ...item,
                  streaming: false,
                  model: currentModelLabel,
                  ...(usage ? { usage } : {}),
                }
              : item
          )
        );
      };

      const ensurePlanCard = () => {
        if (currentPlanId) return currentPlanId;
        const id = crypto.randomUUID();
        currentPlanId = id;
        setTimeline((prev) => [
          ...prev,
          {
            id,
            kind: "plan",
            objective: opts?.objective ?? "",
            model: currentModelLabel,
            phase: "planning",
            steps: [],
            finalResponse: "",
            finalReasoning: "",
          },
        ]);
        return id;
      };

      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        await consumeSseStream(res, (event, payload) => {
          if (event === "meta") {
            if (typeof payload.threadId === "string") {
              setThreadId(payload.threadId);
            }
            if (typeof payload.model === "string") {
              currentModelLabel = payload.model;
              setActiveModel(payload.model);
            }
            if (typeof payload.authMode === "string") {
              setAuthMode(payload.authMode);
            }
            return;
          }

          if (event === "mode_selected") {
            const resolved = payload.mode as ResolvedMode;
            setActiveBranch(resolved);
            if (opts?.userItemId) {
              const uid = opts.userItemId;
              setTimeline((prev) =>
                prev.map((item) =>
                  item.id === uid && item.kind === "user"
                    ? { ...item, resolvedMode: resolved }
                    : item
                )
              );
            }
            if (resolved === "chat") {
              setPhaseBanner(`💬 纯对话分支执行中（${currentModelLabel}）...`);
            } else if (resolved === "plan") {
              ensurePlanCard();
              setPhaseBanner("🗺️ Plan & Solve 规划求解中...");
            } else if (resolved === "code") {
              setPhaseBanner("☁️ 云端编码分支启动中...");
            }
            return;
          }

          // --- Plan-and-Solve 事件 ---
          if (event === "phase") {
            batcher.flushNow();
            const planId = ensurePlanCard();
            const phase = payload.phase;
            if (phase === "planning" || phase === "synthesizing") {
              setTimeline((prev) =>
                prev.map((item) =>
                  item.id === planId && item.kind === "plan"
                    ? { ...item, phase }
                    : item
                )
              );
            }
            return;
          }

          if (event === "plan" && Array.isArray(payload.steps)) {
            batcher.flushNow();
            const planId = ensurePlanCard();
            const steps = payload.steps
              .filter((s): s is string => typeof s === "string")
              .map<PlanStepItem>((title) => ({
                title,
                status: "pending",
                output: "",
                reasoning: "",
              }));
            setTimeline((prev) =>
              prev.map((item) =>
                item.id === planId && item.kind === "plan"
                  ? { ...item, phase: "solving", steps }
                  : item
              )
            );
            return;
          }

          if (event === "step_start" && typeof payload.index === "number") {
            batcher.flushNow();
            const planId = ensurePlanCard();
            const idx = payload.index;
            setTimeline((prev) =>
              prev.map((item) => {
                if (item.id !== planId || item.kind !== "plan") return item;
                return {
                  ...item,
                  phase: "solving",
                  steps: item.steps.map((s, i) =>
                    i === idx ? { ...s, status: "running" } : s
                  ),
                };
              })
            );
            return;
          }

          if (
            event === "step_reasoning" &&
            typeof payload.index === "number" &&
            typeof payload.delta === "string"
          ) {
            ensurePlanCard();
            pendingStepReasonings.set(
              payload.index,
              (pendingStepReasonings.get(payload.index) ?? "") + payload.delta
            );
            batcher.schedule();
            return;
          }

          if (
            event === "step_token" &&
            typeof payload.index === "number" &&
            typeof payload.delta === "string"
          ) {
            ensurePlanCard();
            pendingStepOutputs.set(
              payload.index,
              (pendingStepOutputs.get(payload.index) ?? "") + payload.delta
            );
            batcher.schedule();
            return;
          }

          if (event === "step_done" && typeof payload.index === "number") {
            batcher.flushNow();
            const planId = ensurePlanCard();
            const idx = payload.index;
            const result =
              typeof payload.result === "string" ? payload.result : undefined;
            setTimeline((prev) =>
              prev.map((item) => {
                if (item.id !== planId || item.kind !== "plan") return item;
                return {
                  ...item,
                  steps: item.steps.map((s, i) =>
                    i === idx
                      ? { ...s, status: "done", output: result ?? s.output }
                      : s
                  ),
                };
              })
            );
            return;
          }

          if (event === "final_reasoning" && typeof payload.delta === "string") {
            ensurePlanCard();
            pendingFinalReasoning += payload.delta;
            batcher.schedule();
            return;
          }

          if (event === "final_token" && typeof payload.delta === "string") {
            ensurePlanCard();
            pendingFinal += payload.delta;
            batcher.schedule();
            return;
          }

          // --- Chat / Code Agent 通用事件 ---
          if (event === "status") {
            const message =
              typeof payload.message === "string" ? payload.message : "";
            const phase =
              typeof payload.phase === "string" ? payload.phase : "";
            if (message) {
              setPhaseBanner(message);
              if (phase !== "coding") {
                closeCurrentAssistant();
                setTimeline((prev) => [
                  ...prev,
                  {
                    id: crypto.randomUUID(),
                    kind: "status",
                    phase,
                    message,
                  },
                ]);
              }
            }
            return;
          }

          if (event === "sandbox_ready") {
            setSandboxMeta({
              sandboxId: String(payload.sandboxId ?? ""),
              repoFullName: String(payload.repoFullName ?? ""),
              baseBranch: String(payload.baseBranch ?? "main"),
              workBranch: String(payload.workBranch ?? ""),
            });
            return;
          }

          if (event === "reasoning" && typeof payload.delta === "string") {
            pendingReasoning += payload.delta;
            batcher.schedule();
            return;
          }

          if (event === "token" && typeof payload.delta === "string") {
            pendingToken += payload.delta;
            batcher.schedule();
            return;
          }

          if (event === "tool_start") {
            closeCurrentAssistant();
            const callId = String(payload.callId ?? crypto.randomUUID());
            setTimeline((prev) => [
              ...prev,
              {
                id: `tool-${callId}`,
                kind: "tool",
                callId,
                name: String(payload.name ?? "tool"),
                args: (payload.args ?? {}) as Record<string, unknown>,
                step: Number(payload.step ?? 0),
                status: "running",
              },
            ]);
            return;
          }

          if (event === "tool_end") {
            const callId = String(payload.callId ?? "");
            setTimeline((prev) =>
              prev.map((item) =>
                item.kind === "tool" && item.callId === callId
                  ? {
                      ...item,
                      status: payload.isError ? "error" : "done",
                      output: String(payload.output ?? ""),
                      durationMs: Number(payload.durationMs ?? 0),
                    }
                  : item
              )
            );
            return;
          }

          if (event === "diff_ready") {
            setChangedFiles(
              Array.isArray(payload.changedFiles)
                ? (payload.changedFiles as ChangedFileEntry[])
                : []
            );
            setDiffText(typeof payload.diff === "string" ? payload.diff : "");
            return;
          }

          if (event === "interrupt") {
            closeCurrentAssistant();
            const intr = payload.payload as PublishInterruptPayload | undefined;
            if (intr) {
              setPendingInterrupt(intr);
              setChangedFiles(intr.changedFiles ?? []);
              setDiffText(intr.diff ?? "");
              setPhaseBanner(
                "⏸️ 云端改动已就绪：请在右侧审阅 Diff，可创建 PR、继续修改或销毁沙箱"
              );
            }
            void loadRecentTasks();
            return;
          }

          if (event === "pr_created") {
            closeCurrentAssistant();
            setTimeline((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                kind: "pr",
                prUrl: String(payload.prUrl ?? ""),
                prNumber: Number(payload.prNumber ?? 0),
                workBranch: String(payload.workBranch ?? ""),
              },
            ]);
            void loadRecentTasks();
            return;
          }

          if (event === "done") {
            const usage = payload.usage as UsageInfo | undefined;
            closeCurrentAssistant(usage);
            if (currentPlanId) {
              const planId = currentPlanId;
              setTimeline((prev) =>
                prev.map((item) =>
                  item.id === planId &&
                  item.kind === "plan" &&
                  item.phase !== "error"
                    ? { ...item, phase: "done" }
                    : item
                )
              );
              setPhaseBanner(
                "✅ 计划求解已完成并写入当前会话记忆，可直接说「按上面方案改代码」"
              );
            } else if (payload.status === "completed") {
              setPendingInterrupt(null);
              if (url.endsWith("/resume")) {
                setSandboxMeta(null);
                setPhaseBanner("✅ 云端编码流程已结束，沙箱已释放，可继续对话");
              } else {
                setPhaseBanner("✅ 回复完成，可继续在当前会话对话或编码");
              }
            }
            void loadRecentTasks();
            return;
          }

          if (event === "error") {
            closeCurrentAssistant();
            const msg =
              typeof payload.message === "string"
                ? payload.message
                : "执行出错";
            setPhaseBanner(`❌ ${msg}`);
            if (currentPlanId) {
              const planId = currentPlanId;
              setTimeline((prev) =>
                prev.map((item) =>
                  item.id === planId && item.kind === "plan"
                    ? { ...item, phase: "error", errorMessage: msg }
                    : item
                )
              );
            } else {
              setTimeline((prev) => [
                ...prev,
                { id: crypto.randomUUID(), kind: "error", message: msg },
              ]);
            }
            void loadRecentTasks();
          }
        });

        closeCurrentAssistant();
      } catch (err) {
        closeCurrentAssistant();
        if (err instanceof Error && err.name === "AbortError") {
          setPhaseBanner("⏹️ 已手动停止生成");
          if (currentPlanId) {
            const planId = currentPlanId;
            setTimeline((prev) =>
              prev.map((item) =>
                item.id === planId && item.kind === "plan"
                  ? { ...item, phase: "stopped" }
                  : item
              )
            );
          }
        } else {
          const msg = err instanceof Error ? err.message : "请求失败";
          setPhaseBanner(`❌ ${msg}`);
          setTimeline((prev) => [
            ...prev,
            { id: crypto.randomUUID(), kind: "error", message: msg },
          ]);
        }
      } finally {
        batcher.cancel();
        if (activeBatcherRef.current === batcher) activeBatcherRef.current = null;
        abortRef.current = null;
        setRunning(false);
        setActiveBranch(null);
      }
    },
    [activeModel, loadRecentTasks]
  );

  const handleSubmitUnified = useCallback(
    async (rawText?: string, overrideMode?: RequestedMode) => {
      const raw = (rawText ?? inputText).trim();
      if (!raw || running) return;

      if (pendingInterrupt) {
        setTimeline((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "status",
            phase: "hint",
            message:
              "当前存在等待审阅的云端代码改动，请先在右侧点击「推送创建 PR」「继续修改」或「仅保留 Diff 并销毁沙箱」。",
          },
        ]);
        return;
      }

      const parsed = parseSlashCommand(raw, overrideMode ?? workMode);
      if (!parsed.content) {
        setTimeline((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "status",
            phase: "hint",
            message: `请在 /${parsed.mode} 后输入具体内容。`,
          },
        ]);
        return;
      }

      const userItemId = crypto.randomUUID();
      setInputText("");
      setSlashDismissed(false);
      setWorkMode(parsed.mode);

      if (parsed.mode === "code") {
        setPrTitle(`[CloudForge] ${parsed.content.slice(0, 60)}`);
      }

      setTimeline((prev) => [
        ...prev,
        {
          id: userItemId,
          kind: "user",
          content: parsed.content,
          mode: parsed.mode,
        },
      ]);

      await streamUnifiedEndpoint(
        "/api/agent/stream",
        {
          message: parsed.content,
          mode: parsed.mode,
          threadId: threadId ?? undefined,
          repoUrl: repoUrl.trim() || undefined,
          baseBranch: baseBranch.trim() || undefined,
          githubToken: githubToken.trim() || undefined,
        },
        { userItemId, objective: parsed.content }
      );
    },
    [
      baseBranch,
      githubToken,
      inputText,
      pendingInterrupt,
      repoUrl,
      running,
      streamUnifiedEndpoint,
      threadId,
      workMode,
    ]
  );

  const handleExecutePlanAsCode = useCallback(
    (objective: string) => {
      if (running) return;
      void handleSubmitUnified(
        `请严格按照我们在上面刚刚生成的最终方案，在当前仓库中落地修改代码并完成验证（原始目标：${objective}）`,
        "code"
      );
    },
    [handleSubmitUnified, running]
  );

  async function handleResume(action: "approve_pr" | "revise" | "finish") {
    if (!threadId || running) return;
    if (action === "revise" && !reviseFeedback.trim()) return;

    const feedback = reviseFeedback.trim();
    setPendingInterrupt(null);
    if (action === "revise") {
      setReviseFeedback("");
      setTimeline((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          kind: "status",
          phase: "revise",
          message: `已提交修改意见，Agent 在同一云端沙箱继续修改：${feedback}`,
        },
      ]);
    }

    await streamUnifiedEndpoint("/api/agent/resume", {
      threadId,
      action,
      prTitle: prTitle.trim() || undefined,
      feedback: action === "revise" ? feedback : undefined,
      githubToken: githubToken.trim() || undefined,
    });
  }

  async function handleStop() {
    activeBatcherRef.current?.cancel();
    abortRef.current?.abort();
    if (activeBranch === "code" && threadId) {
      await fetch(
        `/api/agent/stream?threadId=${encodeURIComponent(threadId)}`,
        { method: "DELETE" }
      ).catch(() => {});
      setSandboxMeta(null);
      setPendingInterrupt(null);
      setPhaseBanner("⏹️ 已中止云端任务并销毁沙箱");
      void loadRecentTasks();
    }
  }

  function handleReset() {
    void handleStop();
    if (threadId && sandboxMeta) {
      void fetch(`/api/agent/stream?threadId=${encodeURIComponent(threadId)}`, {
        method: "DELETE",
      });
    }
    setThreadId(null);
    setAuthMode(null);
    setSandboxMeta(null);
    setTimeline([]);
    setChangedFiles([]);
    setDiffText("");
    setPendingInterrupt(null);
    setInputText("");
    setPhaseBanner(
      "已开启新会话：同一会话内支持 🤖 智能路由、💬 纯对话、🗺️ 计划求解与 ☁️ 云端改代码"
    );
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;

    if (showSlashMenu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedSlashIndex((prev) => (prev + 1) % filteredCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedSlashIndex(
          (prev) =>
            (prev - 1 + filteredCommands.length) % filteredCommands.length
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const selected = filteredCommands[selectedSlashIndex];
        if (selected) selectSlashCommand(selected);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmitUnified();
    }
  }

  const canCreatePr = Boolean(
    pendingInterrupt &&
      (pendingInterrupt.changedFiles.length > 0 || pendingInterrupt.diff.trim())
  );
  const hasAnyToken = Boolean(
    authMode === "github_app" ||
      githubToken.trim() ||
      pendingInterrupt?.hasGithubToken
  );

  const authModeBadge =
    authMode === "github_app"
      ? "🔐 GitHub App 单仓库短期 Token"
      : authMode === "pat"
        ? "🔑 PAT 鉴权"
        : authMode === "public"
          ? "🌐 公开库只读模式"
          : null;

  const placeholderText =
    pendingInterrupt
      ? "请先在右侧完成 Diff 审阅（创建 PR / 继续修改 / 销毁沙箱）..."
      : workMode === "auto"
        ? "像 Codex 一样直接对话、规划或下达改代码指令（输入 / 强制指定模式）..."
        : workMode === "code"
          ? "输入云端代码修改需求（复用当前会话上下文与云端沙箱）..."
          : workMode === "chat"
            ? "输入技术问题开启多轮 SSE 流式对话（共享当前会话记忆）..."
            : "输入要拆解规划的目标（完成后方案自动写入当前会话上下文）...";

  return (
    <main className="agent-shell">
      <header className="agent-header">
        <div>
          <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
            ⚒️ CloudForge · 云端编程 Agent
          </h1>
          <div
            style={{
              fontSize: 12,
              color: "var(--muted)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              marginTop: 4,
            }}
          >
            {sandboxMeta
              ? `thread: ${threadId?.slice(0, 8)} · sandbox: ${sandboxMeta.sandboxId} · ${sandboxMeta.repoFullName} (${sandboxMeta.baseBranch} → ${sandboxMeta.workBranch})`
              : threadId
                ? `thread: ${threadId} · CloudForge Unified LangGraph + Neon + E2B`
                : "Unified LangGraph (Chat + Plan & Solve + Cloud Coding) + Neon + E2B"}
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span
            style={{
              fontSize: 12,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              color: "#93c5fd",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: "5px 10px",
            }}
          >
            ⚡ {activeModel}
          </span>

          {authState?.user ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "4px 10px",
                borderRadius: 8,
                border: "1px solid var(--border)",
                background: "var(--bg)",
                fontSize: 12,
              }}
            >
              {authState.user.avatarUrl ? (
                <img
                  src={authState.user.avatarUrl}
                  alt={authState.user.login}
                  width={20}
                  height={20}
                  style={{ borderRadius: "50%" }}
                />
              ) : null}
              <span style={{ fontWeight: 600 }}>@{authState.user.login}</span>
              {authState.installUrl ? (
                <a
                  href={authState.installUrl}
                  style={{
                    color: "#93c5fd",
                    textDecoration: "none",
                    fontSize: 12,
                  }}
                >
                  管理授权仓库
                </a>
              ) : null}
              <button
                type="button"
                onClick={() => void handleLogout()}
                style={{
                  cursor: "pointer",
                  background: "transparent",
                  border: "none",
                  color: "var(--muted)",
                  fontSize: 12,
                  padding: 0,
                }}
              >
                退出
              </button>
            </div>
          ) : authState?.configured ? (
            <a
              href="/api/auth/github/login"
              style={{
                textDecoration: "none",
                background: "#238636",
                color: "#fff",
                borderRadius: 8,
                padding: "6px 12px",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              使用 GitHub 登录
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setShowSetupGuide((v) => !v)}
              style={{
                cursor: "pointer",
                background: "var(--warn-bg)",
                border: "1px solid var(--warn-border)",
                color: "#fcd34d",
                borderRadius: 8,
                padding: "6px 10px",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {showSetupGuide ? "收起配置指引" : "⚙️ 配置 Neon / GitHub App"}
            </button>
          )}

          {recentTasks.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowHistory((v) => !v)}
              className="nav-pill"
              style={{ cursor: "pointer", background: "transparent" }}
            >
              历史任务 ({recentTasks.length})
            </button>
          ) : null}

          <button
            type="button"
            onClick={handleReset}
            className="nav-pill"
            style={{ cursor: "pointer", background: "transparent" }}
          >
            新会话
          </button>
        </div>
      </header>

      {authNotice ? (
        <div
          style={{
            padding: "8px 20px",
            borderBottom: "1px solid var(--border)",
            background:
              authNotice.kind === "error"
                ? "var(--error-bg)"
                : "rgba(16, 185, 129, 0.14)",
            color: authNotice.kind === "error" ? "#fecaca" : "#6ee7b7",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{authNotice.text}</span>
          <button
            type="button"
            onClick={() => setAuthNotice(null)}
            style={{
              cursor: "pointer",
              background: "transparent",
              border: "none",
              color: "inherit",
              fontSize: 12,
            }}
          >
            关闭
          </button>
        </div>
      ) : null}

      {showSetupGuide && authState && !authState.configured ? (
        <div
          style={{
            padding: "12px 20px",
            borderBottom: "1px solid var(--border)",
            background: "var(--panel-subtle)",
            fontSize: 12,
            lineHeight: 1.7,
            color: "#cbd5e1",
          }}
        >
          <div style={{ fontWeight: 600, color: "#fcd34d", marginBottom: 4 }}>
            云端持久化与 GitHub App 配置清单（缺少环境变量：
            {authState.missingVars.join("、")}）
          </div>
          <div>
            1. 前往{" "}
            <a
              href="https://github.com/settings/apps/new"
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: "#93c5fd" }}
            >
              https://github.com/settings/apps/new
            </a>{" "}
            创建 GitHub App：
          </div>
          <div
            style={{
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            }}
          >
            • Callback URL: {authState.callbackUrl}
            <br />• Setup URL: {authState.callbackUrl}（勾选 Redirect on update
            &amp; Request user authorization during installation）
            <br />• Repository permissions: Contents = Read and write，Pull
            requests = Read and write
          </div>
          <div style={{ marginTop: 4 }}>
            2. 在 Neon（或 Vercel Marketplace → Neon）创建 Postgres 数据库获取{" "}
            <code>DATABASE_URL</code>，连同 <code>GITHUB_APP_ID</code>、
            <code>GITHUB_APP_SLUG</code>、<code>GITHUB_APP_CLIENT_ID</code>、
            <code>GITHUB_APP_CLIENT_SECRET</code>、
            <code>GITHUB_APP_PRIVATE_KEY</code>、
            <code>APP_ENCRYPTION_SECRET</code> 填入 Vercel 环境变量（或本地{" "}
            <code>.env.local</code>）即可启用完整持久化与一键登录。
          </div>
        </div>
      ) : null}

      {showHistory && recentTasks.length > 0 ? (
        <div
          style={{
            padding: "10px 20px",
            borderBottom: "1px solid var(--border)",
            background: "#0b1220",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            maxHeight: 180,
            overflowY: "auto",
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
            最近云端编码任务（持久化于 Neon PostgreSQL + Drizzle ORM）
          </div>
          {recentTasks.map((t) => (
            <div
              key={t.id}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                fontSize: 12,
                padding: "5px 8px",
                borderRadius: 6,
                background: "var(--panel-subtle)",
                border: "1px solid var(--border)",
              }}
            >
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <strong>{t.repoFullName}</strong> · {t.taskPrompt}
              </span>
              <span
                style={{
                  flexShrink: 0,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <span style={{ color: "var(--muted)" }}>{t.status}</span>
                {t.prUrl ? (
                  <a
                    href={t.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: "#6ee7b7" }}
                  >
                    PR #{t.prNumber}
                  </a>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 仓库选择栏 */}
      <div className="agent-config-bar">
        {authState?.user ? (
          <div style={{ flex: 1.4, minWidth: 220 }}>
            <label className="field-label" htmlFor="repo-select">
              已授权 GitHub App 仓库（{authorizedRepos.length}）
            </label>
            {authorizedRepos.length > 0 ? (
              <div style={{ display: "flex", gap: 6 }}>
                <select
                  id="repo-select"
                  disabled={running || loadingRepos}
                  value={
                    authorizedRepos.find((r) => r.htmlUrl === repoUrl)?.htmlUrl ??
                    ""
                  }
                  onChange={(e) => {
                    const picked = authorizedRepos.find(
                      (r) => r.htmlUrl === e.target.value
                    );
                    if (picked) {
                      setRepoUrl(picked.htmlUrl);
                      setBaseBranch(picked.defaultBranch);
                    }
                  }}
                  className="field-input"
                >
                  <option value="">-- 选择已授权仓库 --</option>
                  {authorizedRepos.map((r) => (
                    <option key={r.id} value={r.htmlUrl}>
                      {r.private ? "🔒 " : "🌐 "}
                      {r.fullName} ({r.defaultBranch})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={loadingRepos}
                  onClick={() => void loadAuthorizedRepos()}
                  className="nav-pill"
                  style={{ height: 36, cursor: "pointer", background: "var(--bg)" }}
                >
                  {loadingRepos ? "..." : "刷新"}
                </button>
              </div>
            ) : (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  height: 36,
                }}
              >
                {authState.installUrl ? (
                  <a
                    href={authState.installUrl}
                    style={{
                      textDecoration: "none",
                      background: "var(--primary)",
                      color: "#fff",
                      borderRadius: 8,
                      padding: "7px 12px",
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    + 安装 GitHub App 并授权仓库
                  </a>
                ) : (
                  <span style={{ fontSize: 12, color: "var(--muted)" }}>
                    暂无授权仓库
                  </span>
                )}
              </div>
            )}
          </div>
        ) : null}

        <div style={{ flex: 1.6, minWidth: 230 }}>
          <label className="field-label" htmlFor="repo-url">
            GitHub 仓库地址（云端编码目标仓库）
          </label>
          <input
            id="repo-url"
            type="text"
            value={repoUrl}
            disabled={running}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/owner/repo"
            className="field-input"
          />
        </div>

        <div style={{ flex: 0.6, minWidth: 120 }}>
          <label className="field-label" htmlFor="base-branch">
            基准分支（可选）
          </label>
          <input
            id="base-branch"
            type="text"
            value={baseBranch}
            disabled={running}
            onChange={(e) => setBaseBranch(e.target.value)}
            placeholder="默认分支"
            className="field-input"
          />
        </div>

        {!authState?.user ? (
          <div style={{ display: "flex", alignItems: "flex-end" }}>
            <button
              type="button"
              onClick={() => setShowPatFallback((v) => !v)}
              className="nav-pill"
              style={{
                height: 36,
                cursor: "pointer",
                background: showPatFallback ? "var(--bg)" : "transparent",
              }}
            >
              {showPatFallback ? "隐藏 PAT" : "PAT 兜底"}
            </button>
          </div>
        ) : null}
      </div>

      {showPatFallback && !authState?.user ? (
        <div
          style={{
            padding: "8px 20px 12px",
            borderBottom: "1px solid var(--border)",
            background: "var(--panel-subtle)",
          }}
        >
          <label className="field-label" htmlFor="gh-token">
            可选兜底 PAT（未配置 GitHub App OAuth 时可临时填入 Fine-grained PAT，仅用于当前请求，绝不落盘）
          </label>
          <input
            id="gh-token"
            type="password"
            value={githubToken}
            onChange={(e) => setGithubToken(e.target.value)}
            placeholder="github_pat_..."
            className="field-input"
          />
        </div>
      ) : null}

      <div className="agent-status-strip">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <span>{phaseBanner}</span>
          {authModeBadge ? (
            <span
              style={{
                fontSize: 11,
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--panel-subtle)",
                border: "1px solid var(--border)",
                color: authMode === "github_app" ? "#6ee7b7" : "#93c5fd",
              }}
            >
              {authModeBadge}
            </span>
          ) : null}
        </div>
        {running ? (
          <button
            type="button"
            onClick={() => void handleStop()}
            style={{
              cursor: "pointer",
              border: "none",
              borderRadius: 6,
              padding: "4px 10px",
              fontSize: 12,
              fontWeight: 600,
              color: "#fff",
              background: "var(--reject)",
            }}
          >
            {activeBranch === "code" ? "停止并销毁沙箱" : "停止生成"}
          </button>
        ) : null}
      </div>

      <div className="agent-grid">
        {/* 左栏：单图统一会话时间线 */}
        <section className="agent-pane">
          <div className="agent-pane-scroll">
            {timeline.length === 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div
                  style={{
                    fontSize: 13,
                    color: "var(--muted)",
                    lineHeight: 1.65,
                  }}
                >
                  所有模式现已合并至 <strong>同一个 LangGraph 状态图</strong>{" "}
                  并共享同一个 <code>thread_id</code>{" "}
                  上下文：你可以先在会话里讨论技术方案或用{" "}
                  <code>/plan</code> 拆解步骤，再直接下达编码需求（或{" "}
                  <code>/code</code>），Agent 会无缝承接前文记忆在云端 E2B
                  沙箱修改代码。
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--muted)",
                      fontWeight: 600,
                    }}
                  >
                    快速体验（点击一键运行）：
                  </div>
                  {QUICK_EXAMPLES.map((ex) => (
                    <button
                      key={ex.label}
                      type="button"
                      disabled={running}
                      onClick={() =>
                        void handleSubmitUnified(ex.prompt, ex.mode)
                      }
                      style={{
                        cursor: running ? "not-allowed" : "pointer",
                        textAlign: "left",
                        padding: "9px 12px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--panel-subtle)",
                        color: "var(--text)",
                        fontSize: 13,
                        lineHeight: 1.5,
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          color: "#93c5fd",
                        }}
                      >
                        {ex.label}
                      </span>
                      <span>{ex.prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {timeline.map((item) => (
              <TimelineRow
                key={item.id}
                item={item}
                busy={running}
                onExecutePlanAsCode={handleExecutePlanAsCode}
              />
            ))}
            <div ref={timelineEndRef} />
          </div>

          <div
            style={{
              position: "relative",
              borderTop: "1px solid var(--border)",
            }}
          >
            {showSlashMenu ? (
              <div
                role="listbox"
                aria-label="斜杠指令列表"
                style={{
                  position: "absolute",
                  left: 14,
                  right: 14,
                  bottom: "calc(100% + 8px)",
                  background: "var(--panel)",
                  border: "1px solid var(--primary)",
                  borderRadius: 12,
                  padding: 6,
                  boxShadow: "0 12px 32px rgba(0, 0, 0, 0.45)",
                  zIndex: 20,
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--muted)",
                    padding: "4px 10px",
                  }}
                >
                  斜杠指令（↑↓ 选择，Enter / Tab 填入，Esc 关闭）
                </div>
                {filteredCommands.map((cmd, idx) => {
                  const active = idx === selectedSlashIndex;
                  return (
                    <button
                      key={cmd.mode}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onMouseEnter={() => setSelectedSlashIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectSlashCommand(cmd);
                      }}
                      style={{
                        cursor: "pointer",
                        textAlign: "left",
                        background: active
                          ? "var(--panel-subtle)"
                          : "transparent",
                        border: active
                          ? "1px solid var(--primary)"
                          : "1px solid transparent",
                        borderRadius: 8,
                        padding: "7px 10px",
                        color: "var(--text)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 2,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 13, fontWeight: 600 }}>
                          {cmd.label}
                        </span>
                        <span
                          style={{
                            fontSize: 11,
                            color: "#93c5fd",
                            background: "var(--bg)",
                            border: "1px solid var(--border)",
                            borderRadius: 999,
                            padding: "1px 8px",
                          }}
                        >
                          {cmd.badge}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>
                        {cmd.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* 模式切换胶囊 */}
            <div
              style={{
                padding: "8px 14px 0",
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              {(
                [
                  { mode: "auto", label: "🤖 智能路由" },
                  { mode: "code", label: "☁️ 云端编码" },
                  { mode: "chat", label: "💬 纯对话" },
                  { mode: "plan", label: "🗺️ 计划求解" },
                ] as const
              ).map((tab) => {
                const active = workMode === tab.mode;
                return (
                  <button
                    key={tab.mode}
                    type="button"
                    disabled={running}
                    onClick={() => setWorkMode(tab.mode)}
                    style={{
                      cursor: running ? "not-allowed" : "pointer",
                      borderRadius: 999,
                      padding: "4px 10px",
                      fontSize: 12,
                      fontWeight: 600,
                      border: active
                        ? "1px solid var(--primary)"
                        : "1px solid var(--border)",
                      background: active
                        ? "rgba(59, 130, 246, 0.2)"
                        : "transparent",
                      color: active ? "#fff" : "var(--muted)",
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (showSlashMenu) {
                  const selected = filteredCommands[selectedSlashIndex];
                  if (selected) {
                    selectSlashCommand(selected);
                    return;
                  }
                }
                void handleSubmitUnified();
              }}
              style={{
                padding: "10px 14px 12px",
                display: "flex",
                gap: 8,
                alignItems: "flex-end",
              }}
            >
              <button
                type="button"
                title="唤出斜杠指令 (/auto、/code、/chat、/plan)"
                disabled={running || Boolean(pendingInterrupt)}
                onClick={() => {
                  setSlashDismissed(false);
                  if (!inputText.startsWith("/")) setInputText("/");
                  textareaRef.current?.focus();
                }}
                style={{
                  cursor:
                    running || Boolean(pendingInterrupt)
                      ? "not-allowed"
                      : "pointer",
                  opacity: running || Boolean(pendingInterrupt) ? 0.5 : 1,
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  width: 40,
                  height: 42,
                  fontSize: 16,
                  fontWeight: 700,
                  color: "var(--muted)",
                  background: "var(--bg)",
                  flexShrink: 0,
                }}
              >
                /
              </button>

              <textarea
                ref={textareaRef}
                rows={2}
                value={inputText}
                disabled={running || Boolean(pendingInterrupt)}
                onChange={(e) => {
                  setInputText(e.target.value);
                  setSlashDismissed(false);
                }}
                onKeyDown={handleKeyDown}
                placeholder={placeholderText}
                style={{
                  flex: 1,
                  padding: "9px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  background: "var(--bg)",
                  color: "var(--text)",
                  fontSize: 13,
                  fontFamily: "inherit",
                  resize: "none",
                }}
              />

              {running ? (
                <button
                  type="button"
                  onClick={() => void handleStop()}
                  style={{
                    cursor: "pointer",
                    border: "none",
                    borderRadius: 8,
                    padding: "10px 16px",
                    fontSize: 13,
                    fontWeight: 600,
                    color: "#fff",
                    background: "var(--reject)",
                    height: 42,
                    flexShrink: 0,
                  }}
                >
                  停止
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!inputText.trim() || Boolean(pendingInterrupt)}
                  style={{
                    cursor:
                      !inputText.trim() || Boolean(pendingInterrupt)
                        ? "not-allowed"
                        : "pointer",
                    opacity:
                      !inputText.trim() || Boolean(pendingInterrupt) ? 0.5 : 1,
                    border: "none",
                    borderRadius: 8,
                    padding: "10px 16px",
                    fontSize: 13,
                    fontWeight: 600,
                    color: "#fff",
                    background: "var(--primary)",
                    height: 42,
                    flexShrink: 0,
                  }}
                >
                  发送
                </button>
              )}
            </form>
          </div>
        </section>

        {/* 右栏：云端工作区 Diff 审阅 + PR 交付面板 */}
        <section className="agent-pane">
          <div className="agent-pane-scroll">
            {pendingInterrupt ? (
              <div
                style={{
                  background: "var(--warn-bg)",
                  border: "1px solid var(--warn-border)",
                  borderRadius: 10,
                  padding: "14px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div
                  style={{ fontWeight: 600, fontSize: 14, color: "#fcd34d" }}
                >
                  📦 云端改动已就绪 · 请审阅 Diff 并选择交付方式
                </div>
                <div
                  style={{ fontSize: 12, color: "#fde68a", lineHeight: 1.5 }}
                >
                  目标分支：{pendingInterrupt.repoFullName} (
                  {pendingInterrupt.workBranch} → {pendingInterrupt.baseBranch})
                </div>

                <input
                  type="text"
                  value={prTitle}
                  disabled={running}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder="Pull Request 标题..."
                  className="field-input"
                />

                {!hasAnyToken ? (
                  <div style={{ fontSize: 12, color: "#fde68a" }}>
                    提示：当前仓库未绑定 GitHub App 授权（且未配置 PAT）。请先使用 GitHub 登录并安装 App 到该仓库，或点顶部「PAT 兜底」填入 Token 后再创建 PR；也可直接复制下方 Diff。
                  </div>
                ) : null}

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={running || !canCreatePr}
                    onClick={() => void handleResume("approve_pr")}
                    style={{
                      cursor:
                        running || !canCreatePr ? "not-allowed" : "pointer",
                      opacity: running || !canCreatePr ? 0.5 : 1,
                      border: "none",
                      borderRadius: 8,
                      padding: "8px 14px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: "#fff",
                      background: "var(--approve)",
                    }}
                  >
                    ✅ 推送分支并创建 PR
                  </button>

                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void handleResume("finish")}
                    style={{
                      cursor: running ? "not-allowed" : "pointer",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      padding: "8px 12px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--text)",
                      background: "var(--bg)",
                    }}
                  >
                    仅保留 Diff 并销毁沙箱
                  </button>
                </div>

                <div
                  style={{
                    borderTop: "1px solid rgba(217, 119, 6, 0.35)",
                    paddingTop: 10,
                    display: "flex",
                    gap: 8,
                  }}
                >
                  <input
                    type="text"
                    value={reviseFeedback}
                    disabled={running}
                    onChange={(e) => setReviseFeedback(e.target.value)}
                    placeholder="或输入修改意见，让 Agent 在同一云端沙箱继续修改..."
                    className="field-input"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    disabled={running || !reviseFeedback.trim()}
                    onClick={() => void handleResume("revise")}
                    style={{
                      cursor:
                        running || !reviseFeedback.trim()
                          ? "not-allowed"
                          : "pointer",
                      opacity: running || !reviseFeedback.trim() ? 0.5 : 1,
                      border: "none",
                      borderRadius: 8,
                      padding: "8px 12px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: "#fff",
                      background: "var(--primary)",
                      flexShrink: 0,
                    }}
                  >
                    继续修改
                  </button>
                </div>
              </div>
            ) : null}

            <DiffViewer changedFiles={changedFiles} diff={diffText} />
          </div>
        </section>
      </div>
    </main>
  );
}
