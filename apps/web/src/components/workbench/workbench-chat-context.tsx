"use client";

import type { ChatStatus } from "ai";
import React, { createContext, useContext } from "react";
import type {
  PlanReviewResumeAction,
  PublishResumeAction,
} from "@/hooks/use-workbench-chat";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import type { CloudForgeUIMessage } from "@/lib/chat/types";
import type { SessionDetailSnapshot } from "@/lib/server/session-cache";
import type { ClarificationAnswerItem } from "@/lib/unified-agent/graph";

export interface WorkbenchChatContextValue {
  messages: CloudForgeUIMessage[];
  status: ChatStatus;
  running: boolean;
  error: Error | undefined;
  isInitializingSession: (threadId: string) => boolean;
  isThreadStreaming: (threadId: string) => boolean;
  shouldBypassServerCache: (threadId: string) => boolean;
  waitForPendingDispatch: (threadId: string) => Promise<void>;
  syncConversationSnapshot: (
    detail: SessionDetailSnapshot,
    options?: { isFreshServerData?: boolean }
  ) => void;
  activateHomeRoute: () => void;
  onSubmit: (
    rawText?: string,
    attachments?: SerializedMessageAttachment[]
  ) => Promise<boolean>;
  onStop: () => void;
  onQuickSubmit: (prompt: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onResumePublish: (action: PublishResumeAction) => void;
  onResumeClarification: (
    answers: ClarificationAnswerItem[],
    note?: string
  ) => void;
  onResumePlanReview: (
    action: PlanReviewResumeAction,
    feedback?: string
  ) => void;
}

const WorkbenchChatContext = createContext<WorkbenchChatContextValue | null>(
  null
);

export function WorkbenchChatProvider({
  value,
  children,
}: {
  value: WorkbenchChatContextValue;
  children: React.ReactNode;
}) {
  return (
    <WorkbenchChatContext.Provider value={value}>
      {children}
    </WorkbenchChatContext.Provider>
  );
}

export function useWorkbenchChatContext(): WorkbenchChatContextValue {
  const ctx = useContext(WorkbenchChatContext);
  if (!ctx) {
    throw new Error(
      "useWorkbenchChatContext 必须在 WorkbenchChatProvider 内部使用"
    );
  }
  return ctx;
}
