"use client";

import Link from "next/link";
import { useState } from "react";
import type { InterruptPayload } from "@/lib/approval-graph";

type TimelineItem =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | {
      id: string;
      kind: "approval";
      threadId: string;
      interrupt: InterruptPayload;
      comment: string;
      resolved?: { approved: boolean };
    };

export default function ApprovalDemoPage() {
  const [items, setItems] = useState<TimelineItem[]>([
    {
      id: "welcome",
      kind: "assistant",
      text: "输入任意指令（例如：「清理 30 天前的测试数据库」），后端会在 approval 节点触发 interrupt 并等待你审批。",
    },
  ]);
  const [input, setInput] = useState("");
  const [threadId, setThreadId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const hasPendingApproval = items.some(
    (item) => item.kind === "approval" && !item.resolved
  );

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    const message = input.trim();
    if (!message || loading || hasPendingApproval) return;

    setItems((prev) => [
      ...prev,
      { id: crypto.randomUUID(), kind: "user", text: message },
    ]);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "发送失败");
      }

      setThreadId(data.threadId);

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
            text: data.state.finalReply,
          },
        ]);
      }
    } catch (err) {
      setItems((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          kind: "assistant",
          text: `错误：${err instanceof Error ? err.message : "请求失败"}`,
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  async function handleDecision(
    itemId: string,
    targetThreadId: string,
    approved: boolean
  ) {
    const target = items.find((i) => i.id === itemId);
    const comment = target?.kind === "approval" ? target.comment : "";

    setLoading(true);
    try {
      const res = await fetch("/api/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: targetThreadId,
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
            ? { ...item, resolved: { approved } }
            : item
        ),
        {
          id: crypto.randomUUID(),
          kind: "assistant",
          text:
            data.status === "completed"
              ? data.state.finalReply
              : "收到，等待下一步输入",
        },
      ]);
    } catch (err) {
      setItems((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          kind: "assistant",
          text: `恢复失败：${err instanceof Error ? err.message : "未知错误"}`,
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  function handleReset() {
    setThreadId(null);
    setInput("");
    setLoading(false);
    setItems([
      {
        id: "welcome-reset",
        kind: "assistant",
        text: "已开启新会话。输入任意指令，后端会在 approval 节点触发 interrupt 并等待你审批。",
      },
    ]);
  }

  return (
    <main
      style={{
        width: "100%",
        maxWidth: 720,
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
          padding: "16px 20px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
            Next.js + LangGraph Interrupt &amp; Resume
          </h1>
          <div
            style={{
              fontSize: 12,
              color: "var(--muted)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              marginTop: 4,
            }}
          >
            thread_id: {threadId ?? "(未开始)"}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Link
            href="/"
            style={{
              textDecoration: "none",
              border: "1px solid var(--border)",
              color: "var(--muted)",
              borderRadius: 8,
              padding: "6px 10px",
              fontSize: 12,
            }}
          >
            返回 Bot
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
        style={{
          flex: 1,
          overflowY: "auto",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {items.map((item) => {
          if (item.kind === "user" || item.kind === "assistant") {
            const isUser = item.kind === "user";
            return (
              <div
                key={item.id}
                style={{
                  alignSelf: isUser ? "flex-end" : "flex-start",
                  maxWidth: "85%",
                  padding: "12px 14px",
                  borderRadius: 10,
                  lineHeight: 1.5,
                  fontSize: 14,
                  whiteSpace: "pre-wrap",
                  background: isUser ? "var(--primary)" : "var(--bg)",
                  border: isUser ? "none" : "1px solid var(--border)",
                  color: "#fff",
                }}
              >
                {item.text}
              </div>
            );
          }

          return (
            <div
              key={item.id}
              style={{
                alignSelf: "flex-start",
                width: "100%",
                maxWidth: 520,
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
                    ? "✅ 已提交批准，图已恢复执行"
                    : "❌ 已提交拒绝，图已恢复执行"
                  : "⏸️ 等待人工审批 (Graph Interrupted)"}
              </div>
              <div
                style={{
                  fontSize: 13,
                  color: "#fde68a",
                  whiteSpace: "pre-wrap",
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
                disabled={Boolean(item.resolved) || loading}
                onChange={(e) => {
                  const val = e.target.value;
                  setItems((prev) =>
                    prev.map((x) =>
                      x.id === item.id && x.kind === "approval"
                        ? { ...x, comment: val }
                        : x
                    )
                  );
                }}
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
                  disabled={Boolean(item.resolved) || loading}
                  onClick={() => handleDecision(item.id, item.threadId, true)}
                  style={{
                    cursor:
                      Boolean(item.resolved) || loading
                        ? "not-allowed"
                        : "pointer",
                    opacity: Boolean(item.resolved) || loading ? 0.5 : 1,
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
                  disabled={Boolean(item.resolved) || loading}
                  onClick={() => handleDecision(item.id, item.threadId, false)}
                  style={{
                    cursor:
                      Boolean(item.resolved) || loading
                        ? "not-allowed"
                        : "pointer",
                    opacity: Boolean(item.resolved) || loading ? 0.5 : 1,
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
        })}
      </section>

      <form
        onSubmit={handleSend}
        style={{
          padding: "14px 16px",
          borderTop: "1px solid var(--border)",
          display: "flex",
          gap: 10,
        }}
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={loading || hasPendingApproval}
          placeholder={
            hasPendingApproval ? "请先完成上方审批..." : "输入要执行的指令..."
          }
          style={{
            flex: 1,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid var(--border)",
            background: "var(--bg)",
            color: "var(--text)",
            fontSize: 14,
          }}
        />
        <button
          type="submit"
          disabled={loading || hasPendingApproval || !input.trim()}
          style={{
            cursor:
              loading || hasPendingApproval || !input.trim()
                ? "not-allowed"
                : "pointer",
            opacity:
              loading || hasPendingApproval || !input.trim() ? 0.5 : 1,
            border: "none",
            borderRadius: 8,
            padding: "10px 18px",
            fontSize: 13,
            fontWeight: 600,
            color: "#fff",
            background: "var(--primary)",
          }}
        >
          发送
        </button>
      </form>
    </main>
  );
}
