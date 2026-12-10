"use client";

import React, { useEffect } from "react";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { useWorkbenchChatContext } from "@/components/workbench/workbench-chat-context";

export function HomeRouteView() {
  const {
    messages,
    running,
    error,
    activateHomeRoute,
    onQuickSubmit,
    onDeleteSession,
    onResumeClarification,
    onResumePlanReview,
  } = useWorkbenchChatContext();

  useEffect(() => {
    activateHomeRoute();
  }, [activateHomeRoute]);

  return (
    <ConversationTimeline
      messages={messages}
      running={running}
      error={error}
      onQuickSubmit={onQuickSubmit}
      onDeleteSession={onDeleteSession}
      onResumeClarification={onResumeClarification}
      onResumePlanReview={onResumePlanReview}
    />
  );
}
