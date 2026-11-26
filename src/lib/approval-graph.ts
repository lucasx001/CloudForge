import { z } from "zod";
import {
  END,
  MemorySaver,
  START,
  StateGraph,
  StateSchema,
  interrupt,
} from "@langchain/langgraph";

export const ChatApprovalState = new StateSchema({
  userMessage: z.string(),
  proposedAction: z.string().default(""),
  approved: z.boolean().default(false),
  reviewerComment: z.string().default(""),
  finalReply: z.string().default(""),
});

export interface InterruptPayload {
  question: string;
  action: string;
  userMessage: string;
}

export interface ResumePayload {
  approved: boolean;
  comment: string;
}

function analyzeNode(state: typeof ChatApprovalState.State) {
  const proposedAction = `拟执行敏感操作：根据用户指令「${state.userMessage}」进行数据变更`;
  return { proposedAction };
}

function approvalNode(state: typeof ChatApprovalState.State) {
  const decision = interrupt<InterruptPayload, ResumePayload>({
    question: "检测到敏感操作，请审批是否继续执行：",
    action: state.proposedAction,
    userMessage: state.userMessage,
  });

  return {
    approved: decision.approved,
    reviewerComment: decision.comment,
  };
}

function executeNode(state: typeof ChatApprovalState.State) {
  const commentText = state.reviewerComment
    ? `（备注：${state.reviewerComment}）`
    : "";

  const finalReply = state.approved
    ? `✅ 审批通过，已完成操作：「${state.userMessage}」${commentText}`
    : `❌ 审批未通过，已取消操作：「${state.userMessage}」${commentText}`;

  return { finalReply };
}

// 挂载到 globalThis，避免 Next.js 开发模式下热更新导致 MemorySaver 状态丢失
const globalForGraph = globalThis as unknown as {
  __approvalCheckpointer?: MemorySaver;
};

const checkpointer =
  globalForGraph.__approvalCheckpointer ?? new MemorySaver();

if (process.env.NODE_ENV !== "production") {
  globalForGraph.__approvalCheckpointer = checkpointer;
}

export const approvalGraph = new StateGraph(ChatApprovalState)
  .addNode("analyze", analyzeNode)
  .addNode("approval", approvalNode)
  .addNode("execute", executeNode)
  .addEdge(START, "analyze")
  .addEdge("analyze", "approval")
  .addEdge("approval", "execute")
  .addEdge("execute", END)
  .compile({ checkpointer });
