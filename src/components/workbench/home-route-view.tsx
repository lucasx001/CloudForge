"use client";

import React, { useEffect } from "react";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { PromptComposer } from "@/components/workbench/prompt-composer";
import { useWorkbenchChatContext } from "@/components/workbench/workbench-chat-context";

export function HomeRouteView() {
  const {
    messages,
    status,
    running,
    error,
    activateHomeRoute,
    onSubmit,
    onStop,
    onQuickSubmit,
    onDeleteSession,
    onResumeClarification,
    onResumePlanReview,
  } = useWorkbenchChatContext();

  useEffect(() => {
    activateHomeRoute();
  }, [activateHomeRoute]);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <ConversationTimeline
        messages={messages}
        running={running}
        error={error}
        diffPanelOpen={false}
        onQuickSubmit={onQuickSubmit}
        onDeleteSession={onDeleteSession}
        onResumeClarification={onResumeClarification}
        onResumePlanReview={onResumePlanReview}
      />
      <PromptComposer
        status={status}
        running={running}
        diffPanelOpen={false}
        onSubmit={onSubmit}
        onStop={onStop}
      />
    </section>
  );
}
