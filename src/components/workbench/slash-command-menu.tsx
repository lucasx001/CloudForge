"use client";

import React from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface SlashCommandItem {
  command: string;
  label: string;
  badge: string;
  description: string;
}

export interface SlashCommandMenuProps<T extends SlashCommandItem> {
  commands: readonly T[];
  selectedIndex: number;
  onSelect: (option: T) => void;
  onHoverIndex: (index: number) => void;
  hint?: string;
  className?: string;
}

function SlashCommandMenuInner<T extends SlashCommandItem>({
  commands,
  selectedIndex,
  onSelect,
  onHoverIndex,
  hint = "斜杠指令（↑↓ 选择，Enter / Tab 填入，Esc 关闭）",
  className,
}: SlashCommandMenuProps<T>) {
  if (commands.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label="斜杠指令列表"
      className={cn(
        "absolute right-3 bottom-[calc(100%+6px)] left-3 z-20 flex flex-col gap-0.5 rounded-lg border border-border bg-popover p-1.5 shadow-xl",
        className
      )}
    >
      <div className="px-2.5 py-1 text-[11px] text-muted-foreground">
        {hint}
      </div>
      {commands.map((cmd, idx) => {
        const active = idx === selectedIndex;
        return (
          <button
            key={cmd.command}
            type="button"
            role="option"
            aria-selected={active}
            onMouseEnter={() => onHoverIndex(idx)}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(cmd);
            }}
            className={cn(
              "flex cursor-pointer flex-col gap-0.5 rounded-md border px-2.5 py-1.5 text-left text-foreground transition-colors",
              active
                ? "border-border bg-secondary"
                : "border-transparent bg-transparent hover:bg-secondary/60"
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium">{cmd.label}</span>
              <Badge
                variant="outline"
                className="rounded-md border-border bg-background px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
              >
                {cmd.badge}
              </Badge>
            </div>
            <div className="text-[11px] text-muted-foreground">
              {cmd.description}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export const SlashCommandMenu = React.memo(
  SlashCommandMenuInner
) as typeof SlashCommandMenuInner;
