import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import {
  type CloudForgeUIMessage,
  DEFAULT_MODEL_LABEL,
  summarizeToolArgs,
} from "@/lib/chat/types";
import {
  AskUserQuestionArgsSchema,
  SubmitPlanArgsSchema,
  UpdatePlanArgsSchema,
} from "@/lib/code-agent/tools";
import { extractMessageText } from "@/lib/llm/message-utils";
import { cleanTextAcrossProviders } from "@/lib/llm/registry";

/**
 * 将 LangGraph Checkpointer 持久化保存的 BaseMessage 序列还原为前端 AI SDK UIMessage 数组，
 * 用于在侧边栏切换会话或刷新页面时恢复历史对话、工具调用、implement.md 文档与澄清问答记录。
 */
export function hydrateCheckpointMessages(
  messages: BaseMessage[],
  threadId: string
): CloudForgeUIMessage[] {
  const result: CloudForgeUIMessage[] = [];
  const toolOutputs = new Map<string, string>();

  for (const msg of messages) {
    if (ToolMessage.isInstance(msg)) {
      const callId = msg.tool_call_id;
      if (callId) {
        toolOutputs.set(callId, extractMessageText(msg.content));
      }
    }
  }

  let currentAssistant: CloudForgeUIMessage | null = null;
  let stepCounter = 0;

  const flushAssistant = () => {
    if (currentAssistant && currentAssistant.parts.length > 0) {
      result.push(currentAssistant);
    }
    currentAssistant = null;
  };

  const ensureAssistant = (idHint: string): CloudForgeUIMessage => {
    if (!currentAssistant) {
      currentAssistant = {
        id: idHint,
        role: "assistant",
        metadata: {
          threadId,
          model: DEFAULT_MODEL_LABEL,
        },
        parts: [],
      };
    }
    return currentAssistant;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (ToolMessage.isInstance(msg)) continue;

    if (HumanMessage.isInstance(msg)) {
      const text = extractMessageText(msg.content).trim();
      const rawAttachments = msg.additional_kwargs?.cloudforge_attachments;
      const attachments: SerializedMessageAttachment[] = Array.isArray(
        rawAttachments
      )
        ? (rawAttachments.filter(
            (item): item is SerializedMessageAttachment =>
              Boolean(item && typeof item === "object" && "id" in item && "filename" in item)
          ) as SerializedMessageAttachment[])
        : [];

      // 跳过由 ensure_workspace / prepare_turn / finalize_plan 自动注入的内部提示消息
      if (
        (!text && attachments.length === 0) ||
        msg.additional_kwargs?.cloudforge_internal === true ||
        text.startsWith("[云端沙箱已就绪]") ||
        text.startsWith("[系统提示]")
      ) {
        continue;
      }

      flushAssistant();

      if (text.startsWith("[系统通知：用户已审阅并批准 implement.md 规划文档]")) {
        result.push({
          id: msg.id || `user-${threadId}-${i}`,
          role: "user",
          metadata: {
            threadId,
            isResumeAction: true,
            resumeAction: "approve_plan",
          },
          parts: [
            {
              type: "text",
              text: "已确认 implement.md 规划文档，开始在云端沙箱实施代码改动...",
            },
          ],
        });
        continue;
      }

      const isPlanCmd = text.startsWith("/plan ");
      const displayText = isPlanCmd ? text.slice(6).trim() : text;
      result.push({
        id: msg.id || `user-${threadId}-${i}`,
        role: "user",
        metadata: {
          threadId,
          ...(isPlanCmd ? { slashCommand: "plan" as const } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        parts: displayText ? [{ type: "text", text: displayText }] : [],
      });
      continue;
    }

    if (AIMessage.isInstance(msg)) {
      const target = ensureAssistant(msg.id || `assistant-${threadId}-${i}`);
      const text = cleanTextAcrossProviders(
        extractMessageText(msg.content)
      ).trim();
      const synthPlanMeta = (
        msg.additional_kwargs as
          | {
              cloudforge_plan_doc?: {
                filename?: string;
                title?: string;
                summary?: string;
              };
            }
          | undefined
      )?.cloudforge_plan_doc;

      if (synthPlanMeta && text) {
        target.parts.push({
          type: "data-plan-doc",
          id: `plan-doc-synth-${threadId}-${i}`,
          data: {
            filename: "implement.md",
            title: synthPlanMeta.title?.trim() || "实施规划方案",
            summary:
              synthPlanMeta.summary?.trim() ||
              "已基于当前仓库代码现状生成 implement.md 实施规划文档。",
            content: text,
          },
        });
        continue;
      }

      if (text) {
        target.parts.push({ type: "text", text });
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const call of toolCalls) {
        const callId = call.id || `tool-${i}-${stepCounter}`;
        const args = (call.args ?? {}) as Record<string, unknown>;

        if (call.name === "update_plan") {
          const toolOut = toolOutputs.get(callId);
          if (
            toolOut &&
            (toolOut.startsWith("当前处于 ") || toolOut.startsWith("参数错误："))
          ) {
            continue;
          }
          const parsed = UpdatePlanArgsSchema.safeParse(args);
          if (parsed.success) {
            const existingIdx = target.parts.findIndex(
              (p) => p.type === "data-plan"
            );
            const planPart = {
              type: "data-plan" as const,
              id: `plan-${threadId}-${i}`,
              data: {
                title: parsed.data.title?.trim() || "执行计划",
                steps: parsed.data.steps,
              },
            };
            if (existingIdx >= 0) {
              target.parts[existingIdx] = planPart;
            } else {
              target.parts.push(planPart);
            }
          }
          continue;
        }

        if (call.name === "submit_plan") {
          const toolOut = toolOutputs.get(callId);
          if (
            toolOut &&
            (toolOut.startsWith("当前处于 ") ||
              toolOut.startsWith("提交规划失败"))
          ) {
            continue;
          }
          const parsed = SubmitPlanArgsSchema.safeParse(args);
          if (parsed.success) {
            target.parts.push({
              type: "data-plan-doc",
              id: `plan-doc-${callId}`,
              data: {
                filename: "implement.md",
                title: parsed.data.title,
                summary: parsed.data.summary,
                content: parsed.data.content,
              },
            });
          }
          continue;
        }

        if (call.name === "ask_user_question") {
          const parsed = AskUserQuestionArgsSchema.safeParse(args);
          if (parsed.success) {
            const responseSummary = toolOutputs.get(callId);
            target.parts.push({
              type: "data-clarification",
              id: `clarification-${callId}`,
              data: {
                title: parsed.data.title?.trim() || "澄清问题",
                context: parsed.data.context?.trim() || undefined,
                questions: parsed.data.questions,
                mode: "agent",
                responseSummary,
              },
            });
          }
          continue;
        }

        stepCounter += 1;
        const argSummary = summarizeToolArgs(call.name, args);
        const title = [
          `#${stepCounter} ${call.name}`,
          argSummary ? `· ${argSummary}` : "",
        ]
          .filter(Boolean)
          .join(" ");

        const outputText = toolOutputs.get(callId);
        if (outputText !== undefined) {
          target.parts.push({
            type: "dynamic-tool",
            toolName: call.name,
            toolCallId: callId,
            title,
            state: "output-available",
            input: args,
            output: {
              text: outputText,
              durationMs: 0,
              step: stepCounter,
            },
          });
        } else {
          target.parts.push({
            type: "dynamic-tool",
            toolName: call.name,
            toolCallId: callId,
            title,
            state: "input-available",
            input: args,
          });
        }
      }
    }
  }

  flushAssistant();
  return result;
}
