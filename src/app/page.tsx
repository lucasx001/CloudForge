"use client";

import Link from "next/link";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import type { InterruptPayload } from "@/lib/approval-graph";
import type { DeepSeekModel } from "@/lib/chat-graph";

interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

type SlashCommandName = "approval" | "plan";

interface SlashCommandOption {
  name: SlashCommandName;
  command: string;
  aliases: string[];
  label: string;
  badge: string;
  description: string;
  example: string;
}

const SLASH_COMMANDS: SlashCommandOption[] = [
  {
    name: "approval",
    command: "/approval",
    aliases: ["approval", "审批"],
    label: "/approval · 审批",
    badge: "Interrupt Graph",
    description:
      "走 LangGraph interrupt & resume 流程，执行敏感操作前暂停等待人工审批",
    example: "/approval 清理 30 天前的测试数据库",
  },
  {
    name: "plan",
    command: "/plan",
    aliases: ["plan", "计划"],
    label: "/plan · 计划",
    badge: "Plan & Solve Agent",
    description:
      "根据目标自动拆解执行步骤、逐步求解并汇总最终交付方案（SSE 实时流式）",
    example: "/plan 制定一个从零掌握 LangGraph 的 5 天实战学习计划",
  },
];

interface PlanStepItem {
  title: string;
  status: "pending" | "running" | "done";
  output: string;
  reasoning?: string;
}

type TimelineItem =
  | {
      id: string;
      kind: "user";
      content: string;
      commandTag?: SlashCommandName;
    }
  | {
      id: string;
      kind: "assistant";
      content: string;
      reasoning?: string;
      streaming?: boolean;
      error?: boolean;
      model?: DeepSeekModel;
      usage?: UsageInfo;
    }
  | {
      id: string;
      kind: "approval";
      threadId: string;
      interrupt: InterruptPayload;
      comment: string;
      submitting?: boolean;
      resolved?: { approved: boolean };
    }
  | {
      id: string;
      kind: "plan";
      objective: string;
      model: DeepSeekModel;
      phase: "planning" | "solving" | "synthesizing" | "done" | "error" | "stopped";
      steps: PlanStepItem[];
      finalResponse: string;
      finalReasoning?: string;
      errorMessage?: string;
    };

const WELCOME_ITEM: TimelineItem = {
  id: "welcome",
  kind: "assistant",
  content:
    "你好！我是接入了 DeepSeek API 的 LangGraph 智能 Bot，支持 SSE 实时流式多轮对话。\n输入 `/` 可唤出快捷指令：\n• `/approval <操作>`（或 `/审批`）：触发 LangGraph Interrupt 人工审批流\n• `/plan <目标>`（或 `/计划`）：启动 Plan-and-Solve Agent 自动规划并逐步求解",
};

const QUICK_PROMPTS = [
  "用通俗的语言解释一下什么是 LangGraph？",
  "/approval 清理 30 天前的测试数据库",
  "/plan 制定一个从零掌握 LangGraph 的 5 天实战学习计划",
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

function parseSlashInput(raw: string):
  | { mode: "chat"; content: string }
  | { mode: SlashCommandName; content: string } {
  const trimmed = raw.trim();
  const approvalMatch = trimmed.match(/^\/(?:approval|审批)(?:\s+([\s\S]*))?$/i);
  if (approvalMatch) {
    return { mode: "approval", content: (approvalMatch[1] ?? "").trim() };
  }
  const planMatch = trimmed.match(/^\/(?:plan|计划)(?:\s+([\s\S]*))?$/i);
  if (planMatch) {
    return { mode: "plan", content: (planMatch[1] ?? "").trim() };
  }
  return { mode: "chat", content: trimmed };
}

interface FrameBatcher {
  schedule: () => void;
  flushNow: () => void;
  cancel: () => void;
}

/**
 * 按浏览器渲染帧（requestAnimationFrame，约 16ms / 60fps）合批更新 React 状态：
 * 同一帧内收到的多个 SSE token 增量先暂存在内存缓冲里，下一帧一次性 flush，
 * 避免高频流式推送导致无意义的中间重渲染。
 */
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

async function consumeSseStream(
  res: Response,
  onFrame: (event: string, payload: Record<string, unknown>) => void
) {
  if (!res.ok) {
    let errorMessage = `请求失败 (${res.status})`;
    try {
      const errData = (await res.json()) as { error?: string };
      if (errData.error) errorMessage = errData.error;
    } catch {
      // 非 JSON 响应体时保留状态码提示
    }
    throw new Error(errorMessage);
  }

  if (!res.body) {
    throw new Error("浏览器不支持读取响应流");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatch = (event: string, rawData: string) => {
    try {
      const payload = JSON.parse(rawData) as Record<string, unknown>;
      onFrame(event, payload);
    } catch {
      // 忽略非法 JSON 帧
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

interface TimelineItemRowProps {
  item: TimelineItem;
  onApprovalCommentChange: (itemId: string, value: string) => void;
  onApprovalDecision: (
    itemId: string,
    approvalThreadId: string,
    approved: boolean,
    comment: string
  ) => void;
}

/**
 * 消息级 React.memo 冻结：
 * 流式输出最后一条消息时，所有历史消息气泡（user / assistant / approval / plan）
 * 引用不变，直接跳过重渲染。
 */
const TimelineItemRow = React.memo(function TimelineItemRow({
  item,
  onApprovalCommentChange,
  onApprovalDecision,
}: TimelineItemRowProps) {
  if (item.kind === "user") {
    return (
      <div
        style={{
          alignSelf: "flex-end",
          maxWidth: "85%",
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: 4,
        }}
      >
        {item.commandTag ? (
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: 999,
              background:
                item.commandTag === "approval" ? "var(--warn-bg)" : "#1e1b4b",
              border:
                item.commandTag === "approval"
                  ? "1px solid var(--warn-border)"
                  : "1px solid #6366f1",
              color: item.commandTag === "approval" ? "#fcd34d" : "#c7d2fe",
            }}
          >
            {item.commandTag === "approval"
              ? "⏸️ /approval 审批指令"
              : "🗺️ /plan 计划指令"}
          </span>
        ) : null}
        <div
          style={{
            padding: "12px 14px",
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

  if (item.kind === "assistant") {
    return (
      <div
        style={{
          alignSelf: "flex-start",
          maxWidth: "88%",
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
              background: "var(--panel-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              padding: "8px 12px",
              fontSize: 12,
              color: "var(--muted)",
            }}
          >
            <summary
              style={{
                cursor: "pointer",
                fontWeight: 600,
                userSelect: "none",
              }}
            >
              思考过程 ({item.model ?? "deepseek-reasoner"})
            </summary>
            <div
              style={{
                marginTop: 8,
                whiteSpace: "pre-wrap",
                lineHeight: 1.55,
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
            background: item.error ? "var(--error-bg)" : "var(--bg)",
            border: item.error
              ? "1px solid var(--error-border)"
              : "1px solid var(--border)",
            color: "#fff",
            overflowX: "auto",
          }}
        >
          {item.content ? (
            <MarkdownRenderer
              content={item.content}
              streaming={item.streaming}
            />
          ) : item.streaming ? (
            <div style={{ fontSize: 14, color: "var(--muted)" }}>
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
            {item.model} · tokens: {item.usage.inputTokens} in /{" "}
            {item.usage.outputTokens} out ({item.usage.totalTokens} total)
          </div>
        ) : null}
      </div>
    );
  }

  if (item.kind === "approval") {
    const disabled = Boolean(item.resolved) || Boolean(item.submitting);
    return (
      <div
        style={{
          alignSelf: "flex-start",
          width: "100%",
          maxWidth: 560,
          background: "var(--warn-bg)",
          border: "1px solid var(--warn-border)",
          borderRadius: 10,
          padding: "14px 16px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ fontWeight: 600, fontSize: 14, color: "#fcd34d" }}>
          {item.resolved
            ? item.resolved.approved
              ? "✅ 已提交批准，Interrupt Graph 已恢复执行"
              : "❌ 已提交拒绝，Interrupt Graph 已恢复执行"
            : "⏸️ 等待人工审批 (LangGraph Interrupted)"}
        </div>
        <div
          style={{
            fontSize: 13,
            color: "#fde68a",
            whiteSpace: "pre-wrap",
            lineHeight: 1.5,
          }}
        >
          {item.interrupt.question}
          {"\n"}
          {item.interrupt.action}
        </div>
        <input
          type="text"
          placeholder="可选：填写审批备注..."
          value={item.comment}
          disabled={disabled}
          onChange={(e) => onApprovalCommentChange(item.id, e.target.value)}
          style={{
            width: "100%",
            padding: "8px 10px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--bg)",
            color: "var(--text)",
            fontSize: 13,
          }}
        />
        <div style={{ display: "flex", gap: 10 }}>
          <button
            type="button"
            disabled={disabled}
            onClick={() =>
              onApprovalDecision(item.id, item.threadId, true, item.comment)
            }
            style={{
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.5 : 1,
              border: "none",
              borderRadius: 8,
              padding: "8px 14px",
              fontSize: 13,
              fontWeight: 600,
              color: "#fff",
              background: "var(--approve)",
            }}
          >
            Approve（批准）
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() =>
              onApprovalDecision(item.id, item.threadId, false, item.comment)
            }
            style={{
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.5 : 1,
              border: "none",
              borderRadius: 8,
              padding: "8px 14px",
              fontSize: 13,
              fontWeight: 600,
              color: "#fff",
              background: "var(--reject)",
            }}
          >
            Reject（拒绝）
          </button>
        </div>
      </div>
    );
  }

  // kind === "plan" (Plan-and-Solve Agent 实时看板)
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
        alignSelf: "flex-start",
        width: "100%",
        maxWidth: 720,
        background: "var(--bg)",
        border:
          item.phase === "error"
            ? "1px solid var(--error-border)"
            : "1px solid #4f46e5",
        borderRadius: 12,
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: 12,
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
        <div style={{ fontWeight: 600, fontSize: 14, color: "#c7d2fe" }}>
          🗺️ Plan &amp; Solve Agent · {item.model}
        </div>
        <span
          style={{
            fontSize: 12,
            color:
              item.phase === "done"
                ? "#6ee7b7"
                : item.phase === "error"
                  ? "#fca5a5"
                  : "#a5b4fc",
            background: "var(--panel-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 999,
            padding: "3px 10px",
          }}
        >
          {phaseLabel}
        </span>
      </div>

      {item.steps.length > 0 ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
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
                      lineHeight: 1.5,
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

      {item.finalReasoning ? (
        <details
          open={item.phase === "synthesizing"}
          style={{
            background: "var(--panel-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "8px 12px",
            fontSize: 12,
            color: "var(--muted)",
          }}
        >
          <summary style={{ cursor: "pointer", fontWeight: 600 }}>
            汇总阶段思考过程
          </summary>
          <div
            style={{
              marginTop: 6,
              whiteSpace: "pre-wrap",
              lineHeight: 1.5,
            }}
          >
            {item.finalReasoning}
          </div>
        </details>
      ) : null}

      {item.finalResponse || item.phase === "synthesizing" ? (
        <div
          style={{
            borderTop: "1px solid var(--border)",
            paddingTop: 12,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "#93c5fd",
            }}
          >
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
});

export default function HomePage() {
  const [items, setItems] = useState<TimelineItem[]>([WELCOME_ITEM]);
  const [input, setInput] = useState("");
  const [threadId, setThreadId] = useState<string | null>(null);
  const [model, setModel] = useState<DeepSeekModel>("deepseek-chat");
  const [busy, setBusy] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);

  const abortControllerRef = useRef<AbortController | null>(null);
  const activeBatcherRef = useRef<FrameBatcher | null>(null);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items]);

  useEffect(() => {
    return () => {
      activeBatcherRef.current?.cancel();
      abortControllerRef.current?.abort();
    };
  }, []);

  // 输入以 "/" 开头且还未输入空格时，弹出斜杠指令菜单
  const slashQueryMatch = useMemo(() => {
    if (slashDismissed || busy) return null;
    const match = input.match(/^\/([^\s]*)$/);
    return match ? match[1].toLowerCase() : null;
  }, [input, slashDismissed, busy]);

  const filteredCommands = useMemo(() => {
    if (slashQueryMatch === null) return [];
    if (!slashQueryMatch) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.name.includes(slashQueryMatch) ||
        cmd.aliases.some((alias) => alias.toLowerCase().includes(slashQueryMatch)) ||
        cmd.label.toLowerCase().includes(slashQueryMatch) ||
        cmd.description.toLowerCase().includes(slashQueryMatch)
    );
  }, [slashQueryMatch]);

  const showSlashMenu = filteredCommands.length > 0;

  useEffect(() => {
    setSelectedSlashIndex(0);
  }, [slashQueryMatch]);

  const activeInputCommand = useMemo<SlashCommandName | null>(() => {
    if (/^\/(?:approval|审批)\s/i.test(input)) return "approval";
    if (/^\/(?:plan|计划)\s/i.test(input)) return "plan";
    return null;
  }, [input]);

  function selectSlashCommand(option: SlashCommandOption) {
    setInput(`${option.command} `);
    setSlashDismissed(false);
    textareaRef.current?.focus();
  }

  function handleTriggerSlashButton() {
    if (busy) return;
    setSlashDismissed(false);
    if (!input.startsWith("/")) {
      setInput("/");
    }
    textareaRef.current?.focus();
  }

  async function runApprovalCommand(task: string, rawDisplay: string) {
    const userMsgId = crypto.randomUUID();
    setItems((prev) => [
      ...prev,
      {
        id: userMsgId,
        kind: "user",
        content: rawDisplay,
        commandTag: "approval",
      },
    ]);
    setBusy(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: task }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "触发审批流失败");
      }

      if (data.status === "interrupted") {
        setItems((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "approval",
            threadId: data.threadId,
            interrupt: data.interrupt,
            comment: "",
          },
        ]);
      } else {
        setItems((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "assistant",
            content: data.state?.finalReply ?? "已完成处理",
          },
        ]);
      }
    } catch (err) {
      setItems((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          kind: "assistant",
          error: true,
          content: `错误：${err instanceof Error ? err.message : "请求失败"}`,
        },
      ]);
    } finally {
      setBusy(false);
    }
  }

  const handleApprovalCommentChange = useCallback(
    (itemId: string, value: string) => {
      setItems((prev) =>
        prev.map((x) =>
          x.id === itemId && x.kind === "approval"
            ? { ...x, comment: value }
            : x
        )
      );
    },
    []
  );

  const handleApprovalDecision = useCallback(
    async (
      itemId: string,
      approvalThreadId: string,
      approved: boolean,
      comment: string
    ) => {
      setItems((prev) =>
        prev.map((item) =>
          item.id === itemId && item.kind === "approval"
            ? { ...item, submitting: true }
            : item
        )
      );

      try {
        const res = await fetch("/api/resume", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: approvalThreadId,
            approved,
            comment,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || "恢复执行失败");
        }

        setItems((prev) => [
          ...prev.map((item) =>
            item.id === itemId && item.kind === "approval"
              ? { ...item, submitting: false, resolved: { approved } }
              : item
          ),
          {
            id: crypto.randomUUID(),
            kind: "assistant",
            content:
              data.status === "completed"
                ? data.state.finalReply
                : "收到审批结果，等待下一步操作",
          },
        ]);
      } catch (err) {
        setItems((prev) => [
          ...prev.map((item) =>
            item.id === itemId && item.kind === "approval"
              ? { ...item, submitting: false }
              : item
          ),
          {
            id: crypto.randomUUID(),
            kind: "assistant",
            error: true,
            content: `恢复审批失败：${err instanceof Error ? err.message : "未知错误"}`,
          },
        ]);
      }
    },
    []
  );

  async function runPlanCommand(objective: string, rawDisplay: string) {
    const userMsgId = crypto.randomUUID();
    const planItemId = crypto.randomUUID();

    setItems((prev) => [
      ...prev,
      {
        id: userMsgId,
        kind: "user",
        content: rawDisplay,
        commandTag: "plan",
      },
      {
        id: planItemId,
        kind: "plan",
        objective,
        model,
        phase: "planning",
        steps: [],
        finalResponse: "",
        finalReasoning: "",
      },
    ]);
    setBusy(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    // 流式增量缓冲区：同帧内的多个 token/reasoning 合并为一次 setItems
    const pendingStepOutputs = new Map<number, string>();
    const pendingStepReasonings = new Map<number, string>();
    let pendingFinalResponse = "";
    let pendingFinalReasoning = "";

    const flushPlanDeltas = () => {
      if (
        pendingStepOutputs.size === 0 &&
        pendingStepReasonings.size === 0 &&
        !pendingFinalResponse &&
        !pendingFinalReasoning
      ) {
        return;
      }

      const stepOutputs = new Map(pendingStepOutputs);
      const stepReasonings = new Map(pendingStepReasonings);
      const finalDelta = pendingFinalResponse;
      const finalReasoningDelta = pendingFinalReasoning;

      pendingStepOutputs.clear();
      pendingStepReasonings.clear();
      pendingFinalResponse = "";
      pendingFinalReasoning = "";

      setItems((prev) =>
        prev.map((item) => {
          if (item.id !== planItemId || item.kind !== "plan") return item;
          const nextSteps =
            stepOutputs.size > 0 || stepReasonings.size > 0
              ? item.steps.map((step, i) => {
                  const out = stepOutputs.get(i) ?? "";
                  const reas = stepReasonings.get(i) ?? "";
                  if (!out && !reas) return step;
                  return {
                    ...step,
                    output: step.output + out,
                    reasoning: (step.reasoning ?? "") + reas,
                  };
                })
              : item.steps;

          return {
            ...item,
            phase:
              finalDelta || finalReasoningDelta ? "synthesizing" : item.phase,
            steps: nextSteps,
            finalResponse: item.finalResponse + finalDelta,
            finalReasoning: (item.finalReasoning ?? "") + finalReasoningDelta,
          };
        })
      );
    };

    const batcher = createFrameBatcher(flushPlanDeltas);
    activeBatcherRef.current = batcher;

    try {
      const res = await fetch("/api/plan/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          objective,
          model,
        }),
        signal: controller.signal,
      });

      await consumeSseStream(res, (event, payload) => {
        if (event === "phase") {
          batcher.flushNow();
          const phase = payload.phase;
          if (phase === "planning" || phase === "synthesizing") {
            setItems((prev) =>
              prev.map((item) =>
                item.id === planItemId && item.kind === "plan"
                  ? { ...item, phase }
                  : item
              )
            );
          }
          return;
        }

        if (event === "plan" && Array.isArray(payload.steps)) {
          batcher.flushNow();
          const steps = payload.steps
            .filter((s): s is string => typeof s === "string")
            .map<PlanStepItem>((title) => ({
              title,
              status: "pending",
              output: "",
              reasoning: "",
            }));
          setItems((prev) =>
            prev.map((item) =>
              item.id === planItemId && item.kind === "plan"
                ? { ...item, phase: "solving", steps }
                : item
            )
          );
          return;
        }

        if (event === "step_start" && typeof payload.index === "number") {
          batcher.flushNow();
          const idx = payload.index;
          setItems((prev) =>
            prev.map((item) => {
              if (item.id !== planItemId || item.kind !== "plan") return item;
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
          const idx = payload.index;
          pendingStepReasonings.set(
            idx,
            (pendingStepReasonings.get(idx) ?? "") + payload.delta
          );
          batcher.schedule();
          return;
        }

        if (
          event === "step_token" &&
          typeof payload.index === "number" &&
          typeof payload.delta === "string"
        ) {
          const idx = payload.index;
          pendingStepOutputs.set(
            idx,
            (pendingStepOutputs.get(idx) ?? "") + payload.delta
          );
          batcher.schedule();
          return;
        }

        if (event === "step_done" && typeof payload.index === "number") {
          batcher.flushNow();
          const idx = payload.index;
          const result =
            typeof payload.result === "string" ? payload.result : undefined;
          setItems((prev) =>
            prev.map((item) => {
              if (item.id !== planItemId || item.kind !== "plan") return item;
              return {
                ...item,
                steps: item.steps.map((s, i) =>
                  i === idx
                    ? {
                        ...s,
                        status: "done",
                        output: result ?? s.output,
                      }
                    : s
                ),
              };
            })
          );
          return;
        }

        if (event === "final_reasoning" && typeof payload.delta === "string") {
          pendingFinalReasoning += payload.delta;
          batcher.schedule();
          return;
        }

        if (event === "final_token" && typeof payload.delta === "string") {
          pendingFinalResponse += payload.delta;
          batcher.schedule();
          return;
        }

        if (event === "done") {
          batcher.flushNow();
          setItems((prev) =>
            prev.map((item) =>
              item.id === planItemId && item.kind === "plan"
                ? { ...item, phase: "done" }
                : item
            )
          );
          return;
        }

        if (event === "error") {
          batcher.flushNow();
          const errMsg =
            typeof payload.message === "string"
              ? payload.message
              : "Plan-and-Solve 执行失败";
          setItems((prev) =>
            prev.map((item) =>
              item.id === planItemId && item.kind === "plan"
                ? { ...item, phase: "error", errorMessage: errMsg }
                : item
            )
          );
        }
      });

      batcher.flushNow();
      setItems((prev) =>
        prev.map((item) =>
          item.id === planItemId &&
          item.kind === "plan" &&
          item.phase !== "error" &&
          item.phase !== "stopped"
            ? { ...item, phase: "done" }
            : item
        )
      );
    } catch (err) {
      batcher.flushNow();
      const aborted = err instanceof Error && err.name === "AbortError";
      setItems((prev) =>
        prev.map((item) => {
          if (item.id !== planItemId || item.kind !== "plan") return item;
          if (aborted) {
            return { ...item, phase: "stopped" };
          }
          return {
            ...item,
            phase: "error",
            errorMessage: err instanceof Error ? err.message : "请求失败",
          };
        })
      );
    } finally {
      batcher.cancel();
      if (activeBatcherRef.current === batcher) {
        activeBatcherRef.current = null;
      }
      abortControllerRef.current = null;
      setBusy(false);
    }
  }

  async function runChatStream(text: string) {
    const userMsgId = crypto.randomUUID();
    const assistantMsgId = crypto.randomUUID();

    setItems((prev) => [
      ...prev,
      { id: userMsgId, kind: "user", content: text },
      {
        id: assistantMsgId,
        kind: "assistant",
        content: "",
        reasoning: "",
        streaming: true,
        model,
      },
    ]);
    setBusy(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    // 流式增量缓冲区：同帧内的多个 token/reasoning 合并为一次 setItems
    let pendingContent = "";
    let pendingReasoning = "";

    const flushChatDeltas = () => {
      if (!pendingContent && !pendingReasoning) return;
      const contentDelta = pendingContent;
      const reasoningDelta = pendingReasoning;
      pendingContent = "";
      pendingReasoning = "";

      setItems((prev) =>
        prev.map((item) =>
          item.id === assistantMsgId && item.kind === "assistant"
            ? {
                ...item,
                content: item.content + contentDelta,
                reasoning: (item.reasoning ?? "") + reasoningDelta,
              }
            : item
        )
      );
    };

    const batcher = createFrameBatcher(flushChatDeltas);
    activeBatcherRef.current = batcher;

    try {
      const res = await fetch("/api/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: text,
          threadId: threadId ?? undefined,
          model,
        }),
        signal: controller.signal,
      });

      await consumeSseStream(res, (event, payload) => {
        if (event === "meta") {
          if (typeof payload.threadId === "string") {
            setThreadId(payload.threadId);
          }
          return;
        }

        if (event === "reasoning" && typeof payload.delta === "string") {
          pendingReasoning += payload.delta;
          batcher.schedule();
          return;
        }

        if (event === "token" && typeof payload.delta === "string") {
          pendingContent += payload.delta;
          batcher.schedule();
          return;
        }

        if (event === "done") {
          batcher.flushNow();
          const usage = payload.usage as UsageInfo | undefined;
          setItems((prev) =>
            prev.map((item) =>
              item.id === assistantMsgId && item.kind === "assistant"
                ? { ...item, streaming: false, ...(usage ? { usage } : {}) }
                : item
            )
          );
          return;
        }

        if (event === "error") {
          batcher.flushNow();
          const errMsg =
            typeof payload.message === "string"
              ? payload.message
              : "流式生成出错";
          setItems((prev) =>
            prev.map((item) =>
              item.id === assistantMsgId && item.kind === "assistant"
                ? {
                    ...item,
                    streaming: false,
                    error: true,
                    content: item.content
                      ? `${item.content}\n\n[错误] ${errMsg}`
                      : `错误：${errMsg}`,
                  }
                : item
            )
          );
        }
      });

      batcher.flushNow();
      setItems((prev) =>
        prev.map((item) =>
          item.id === assistantMsgId && item.kind === "assistant"
            ? { ...item, streaming: false }
            : item
        )
      );
    } catch (err) {
      batcher.flushNow();
      const aborted = err instanceof Error && err.name === "AbortError";
      setItems((prev) =>
        prev.map((item) => {
          if (item.id !== assistantMsgId || item.kind !== "assistant") {
            return item;
          }
          if (aborted) {
            return {
              ...item,
              streaming: false,
              content: item.content || "（已手动停止生成）",
            };
          }
          return {
            ...item,
            streaming: false,
            error: true,
            content: `错误：${err instanceof Error ? err.message : "请求失败"}`,
          };
        })
      );
    } finally {
      batcher.cancel();
      if (activeBatcherRef.current === batcher) {
        activeBatcherRef.current = null;
      }
      abortControllerRef.current = null;
      setBusy(false);
    }
  }

  async function sendMessage(rawText?: string) {
    const text = (rawText ?? input).trim();
    if (!text || busy) return;

    const parsed = parseSlashInput(text);

    if (parsed.mode === "approval") {
      if (!parsed.content) {
        setItems((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "assistant",
            content:
              "请在 `/approval` 后输入需要审批的指令，例如：`/approval 清理 30 天前的测试数据库`",
          },
        ]);
        return;
      }
      setInput("");
      setSlashDismissed(false);
      await runApprovalCommand(parsed.content, text);
      return;
    }

    if (parsed.mode === "plan") {
      if (!parsed.content) {
        setItems((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            kind: "assistant",
            content:
              "请在 `/plan` 后输入你想完成的目标，例如：`/plan 制定一个从零掌握 LangGraph 的 5 天实战学习计划`",
          },
        ]);
        return;
      }
      setInput("");
      setSlashDismissed(false);
      await runPlanCommand(parsed.content, text);
      return;
    }

    setInput("");
    setSlashDismissed(false);
    await runChatStream(parsed.content);
  }

  function handleStop() {
    abortControllerRef.current?.abort();
  }

  function handleReset() {
    activeBatcherRef.current?.cancel();
    activeBatcherRef.current = null;
    abortControllerRef.current?.abort();
    setThreadId(null);
    setInput("");
    setBusy(false);
    setSlashDismissed(false);
    setItems([
      {
        id: crypto.randomUUID(),
        kind: "assistant",
        content:
          "已开启新会话。可直接对话，或输入 `/` 唤出 `/approval`（审批）与 `/plan`（计划）指令。",
      },
    ]);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (showSlashMenu) {
      const selected = filteredCommands[selectedSlashIndex];
      if (selected) {
        selectSlashCommand(selected);
        return;
      }
    }
    void sendMessage();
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
        if (selected) {
          selectSlashCommand(selected);
        }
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
      void sendMessage();
    }
  }

  const showQuickPrompts = items.length === 1 && !busy;

  return (
    <main
      style={{
        width: "100%",
        maxWidth: 860,
        display: "flex",
        flexDirection: "column",
        background: "var(--panel)",
        border: "1px solid var(--border)",
        borderRadius: 14,
        overflow: "hidden",
        height: "calc(100vh - 48px)",
      }}
    >
      <header
        style={{
          padding: "14px 20px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
            DeepSeek 智能 Bot · LangGraph SSE
          </h1>
          <div
            style={{
              fontSize: 12,
              color: "var(--muted)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              marginTop: 4,
            }}
          >
            thread_id: {threadId ?? "(首次普通对话后自动创建)"}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <select
            aria-label="选择 DeepSeek 模型"
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value as DeepSeekModel)}
            style={{
              background: "var(--bg)",
              color: "var(--text)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: "6px 10px",
              fontSize: 12,
              cursor: busy ? "not-allowed" : "pointer",
            }}
          >
            <option value="deepseek-chat">deepseek-chat</option>
            <option value="deepseek-reasoner">deepseek-reasoner</option>
          </select>

          <Link
            href="/approval"
            style={{
              textDecoration: "none",
              border: "1px solid var(--border)",
              color: "var(--muted)",
              borderRadius: 8,
              padding: "6px 10px",
              fontSize: 12,
            }}
          >
            独立审批页
          </Link>

          <button
            type="button"
            onClick={handleReset}
            style={{
              cursor: "pointer",
              background: "transparent",
              border: "1px solid var(--border)",
              color: "var(--muted)",
              borderRadius: 8,
              padding: "6px 12px",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            新会话
          </button>
        </div>
      </header>

      <section
        ref={scrollContainerRef}
        style={{
          flex: 1,
          overflowY: "auto",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {items.map((item) => (
          <TimelineItemRow
            key={item.id}
            item={item}
            onApprovalCommentChange={handleApprovalCommentChange}
            onApprovalDecision={handleApprovalDecision}
          />
        ))}

        {showQuickPrompts ? (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 4,
            }}
          >
            {QUICK_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => void sendMessage(prompt)}
                style={{
                  cursor: "pointer",
                  background: "var(--panel-subtle)",
                  border: "1px solid var(--border)",
                  color: "var(--text)",
                  borderRadius: 999,
                  padding: "7px 12px",
                  fontSize: 12,
                  textAlign: "left",
                }}
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}
      </section>

      <div style={{ position: "relative" }}>
        {showSlashMenu ? (
          <div
            role="listbox"
            aria-label="斜杠指令列表"
            style={{
              position: "absolute",
              left: 16,
              right: 16,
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
            {filteredCommands.map((cmd, index) => {
              const active = index === selectedSlashIndex;
              return (
                <button
                  key={cmd.name}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setSelectedSlashIndex(index)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSlashCommand(cmd);
                  }}
                  style={{
                    cursor: "pointer",
                    textAlign: "left",
                    background: active ? "var(--panel-subtle)" : "transparent",
                    border: active
                      ? "1px solid var(--primary)"
                      : "1px solid transparent",
                    borderRadius: 8,
                    padding: "8px 10px",
                    color: "var(--text)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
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
                        color:
                          cmd.name === "approval" ? "#fcd34d" : "#a5b4fc",
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        borderRadius: 999,
                        padding: "2px 8px",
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

        {activeInputCommand ? (
          <div
            style={{
              padding: "6px 16px 0",
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: 12,
              color:
                activeInputCommand === "approval" ? "#fcd34d" : "#c7d2fe",
            }}
          >
            <span>
              {activeInputCommand === "approval"
                ? "⏸️ 当前指令：审批（将触发 Interrupt Graph 人工审批）"
                : "🗺️ 当前指令：计划（将运行 Plan-and-Solve Agent 自动拆解与求解）"}
            </span>
          </div>
        ) : null}

        <form
          onSubmit={handleSubmit}
          style={{
            padding: "12px 16px 14px",
            borderTop: activeInputCommand ? "none" : "1px solid var(--border)",
            display: "flex",
            gap: 10,
            alignItems: "flex-end",
          }}
        >
          <button
            type="button"
            title="唤出斜杠指令 (/approval、/plan)"
            disabled={busy}
            onClick={handleTriggerSlashButton}
            style={{
              cursor: busy ? "not-allowed" : "pointer",
              opacity: busy ? 0.5 : 1,
              border: "1px solid var(--border)",
              borderRadius: 8,
              width: 42,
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
            rows={1}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setSlashDismissed(false);
            }}
            onKeyDown={handleKeyDown}
            disabled={busy}
            placeholder="输入消息，或输入 / 唤出指令（/approval 审批、/plan 计划）..."
            style={{
              flex: 1,
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text)",
              fontSize: 14,
              fontFamily: "inherit",
              lineHeight: 1.5,
              resize: "none",
              minHeight: 42,
              maxHeight: 140,
            }}
          />

          {busy ? (
            <button
              type="button"
              onClick={handleStop}
              style={{
                cursor: "pointer",
                border: "none",
                borderRadius: 8,
                padding: "10px 18px",
                fontSize: 13,
                fontWeight: 600,
                color: "#fff",
                background: "var(--reject)",
                height: 42,
              }}
            >
              停止
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              style={{
                cursor: !input.trim() ? "not-allowed" : "pointer",
                opacity: !input.trim() ? 0.5 : 1,
                border: "none",
                borderRadius: 8,
                padding: "10px 18px",
                fontSize: 13,
                fontWeight: 600,
                color: "#fff",
                background: "var(--primary)",
                height: 42,
              }}
            >
              发送
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
