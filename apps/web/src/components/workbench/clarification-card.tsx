"use client";

import React, { useCallback, useState } from "react";
import { Check, MessageCircleQuestion, Send, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  ClarificationAnswerItem,
  ClarificationInterruptPayload,
} from "@/lib/unified-agent/graph";
import { cn } from "@/lib/utils";

export interface ClarificationCardProps {
  interrupt: ClarificationInterruptPayload;
  running: boolean;
  onSubmit: (answers: ClarificationAnswerItem[], note?: string) => void;
}

interface QuestionDraft {
  selectedKeys: string[];
  customText: string;
}

export const ClarificationCard = React.memo(function ClarificationCard({
  interrupt,
  running,
  onSubmit,
}: ClarificationCardProps) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  const [overallNote, setOverallNote] = useState("");

  const toggleOption = useCallback(
    (questionId: string, optionKey: string, allowMultiple: boolean) => {
      setDrafts((prev) => {
        const current = prev[questionId] ?? {
          selectedKeys: [],
          customText: "",
        };
        const exists = current.selectedKeys.includes(optionKey);
        const nextKeys = allowMultiple
          ? exists
            ? current.selectedKeys.filter((k) => k !== optionKey)
            : [...current.selectedKeys, optionKey]
          : exists
            ? []
            : [optionKey];
        return {
          ...prev,
          [questionId]: { ...current, selectedKeys: nextKeys },
        };
      });
    },
    []
  );

  const updateCustomText = useCallback((questionId: string, text: string) => {
    setDrafts((prev) => {
      const current = prev[questionId] ?? {
        selectedKeys: [],
        customText: "",
      };
      return {
        ...prev,
        [questionId]: { ...current, customText: text },
      };
    });
  }, []);

  const allQuestionsAnswered = interrupt.questions.every((q) => {
    const draft = drafts[q.id];
    if (!draft) return false;
    return draft.selectedKeys.length > 0 || Boolean(draft.customText.trim());
  });

  const handleSubmitSelected = useCallback(() => {
    if (running || !allQuestionsAnswered) return;
    const answers: ClarificationAnswerItem[] = interrupt.questions.map((q) => {
      const draft = drafts[q.id];
      return {
        questionId: q.id,
        selectedKeys: draft?.selectedKeys ?? [],
        customText: draft?.customText.trim() || undefined,
      };
    });
    onSubmit(answers, overallNote.trim() || undefined);
  }, [allQuestionsAnswered, drafts, interrupt.questions, onSubmit, overallNote, running]);

  const handleLetAgentDecide = useCallback(() => {
    if (running) return;
    const answers: ClarificationAnswerItem[] = interrupt.questions.map((q) => ({
      questionId: q.id,
      selectedKeys: [],
    }));
    onSubmit(
      answers,
      overallNote.trim() || "请由你综合项目最佳实践与上下文选择最合适的默认方案继续。"
    );
  }, [interrupt.questions, onSubmit, overallNote, running]);

  return (
    <div className="flex w-full flex-col gap-4 rounded-lg border border-orange-500/35 bg-orange-500/[0.06] p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <MessageCircleQuestion className="size-4 shrink-0 text-orange-600 dark:text-orange-400" />
            <span>{interrupt.title || "需要你的确认后继续执行"}</span>
          </div>
          {interrupt.context ? (
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              {interrupt.context}
            </p>
          ) : null}
        </div>
        <Badge
          variant="outline"
          className="rounded-md border-orange-500/30 bg-orange-500/10 px-2 py-0.5 font-mono text-xs font-medium text-orange-700 dark:text-orange-300"
        >
          {interrupt.mode === "plan" ? "Plan 澄清" : "编码澄清"}
        </Badge>
      </div>

      <div className="flex flex-col gap-4">
        {interrupt.questions.map((q, qIdx) => {
          const draft = drafts[q.id] ?? { selectedKeys: [], customText: "" };
          const allowMultiple = Boolean(q.allowMultiple);

          return (
            <div
              key={q.id}
              className="flex flex-col gap-2.5 rounded-md border border-border bg-background/80 p-3.5"
            >
              <div className="flex items-start justify-between gap-2 text-sm font-medium text-foreground">
                <span>
                  {qIdx + 1}. {q.question}
                </span>
                {allowMultiple ? (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">
                    可多选
                  </span>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-2">
                {q.options.map((opt) => {
                  const selected = draft.selectedKeys.includes(opt.key);
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      disabled={running}
                      onClick={() =>
                        toggleOption(q.id, opt.key, allowMultiple)
                      }
                      className={cn(
                        "flex w-full cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                        selected
                          ? "border-orange-500/60 bg-orange-500/10 text-foreground"
                          : "border-border bg-background/70 text-foreground hover:border-foreground/40 hover:bg-secondary/50"
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm border font-mono text-xs font-semibold",
                          selected
                            ? "border-orange-600 bg-orange-600 text-white dark:border-orange-400 dark:bg-orange-400 dark:text-zinc-950"
                            : "border-border bg-secondary text-muted-foreground"
                        )}
                      >
                        {selected ? (
                          <Check className="size-3.5" />
                        ) : (
                          opt.key
                        )}
                      </span>
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="block text-sm font-medium text-foreground">
                          <span className="mr-1.5 font-mono text-muted-foreground">
                            {opt.key}.
                          </span>
                          {opt.label}
                        </span>
                        {opt.description ? (
                          <span className="block text-xs leading-relaxed text-muted-foreground">
                            {opt.description}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>

              <Input
                type="text"
                value={draft.customText}
                disabled={running}
                onChange={(e) => updateCustomText(q.id, e.target.value)}
                placeholder="或输入自定义回答 / 对本题的补充说明（可选）..."
                className="h-9 bg-background text-sm shadow-none"
              />
            </div>
          );
        })}
      </div>

      {interrupt.questions.length > 1 ? (
        <Input
          type="text"
          value={overallNote}
          disabled={running}
          onChange={(e) => setOverallNote(e.target.value)}
          placeholder="整体补充要求（可选）..."
          className="h-9 bg-background text-sm shadow-none"
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          onClick={handleLetAgentDecide}
          className="h-9 gap-1.5 border-border bg-background text-[13px] font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
        >
          <Sparkles className="size-4" />
          由 Agent 自行决定
        </Button>

        <Button
          type="button"
          size="sm"
          disabled={running || !allQuestionsAnswered}
          onClick={handleSubmitSelected}
          className="h-9 gap-1.5 px-4 text-[13px] font-medium shadow-none"
        >
          <Send className="size-3.5" />
          提交选择并继续
        </Button>
      </div>
    </div>
  );
});
