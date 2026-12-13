"use client";

import React, { useCallback, useMemo } from "react";
import { Check, ChevronDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  getDisabledPlaceholderProviders,
  getEnabledProviders,
} from "@/lib/workbench/models";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface ModelSelectorProps {
  disabled?: boolean;
  className?: string;
}

export const ModelSelector = React.memo(function ModelSelector({
  disabled = false,
  className,
}: ModelSelectorProps) {
  const storeApi = useWorkbenchStoreApi();
  const activeModel = useWorkbenchStore((s) => s.activeModel);

  const enabledProviders = useMemo(
    () => getEnabledProviders(activeModel),
    [activeModel]
  );
  const placeholderProviders = useMemo(
    () => getDisabledPlaceholderProviders(),
    []
  );

  const handleSelectModel = useCallback(
    (modelId: string) => {
      storeApi.getState().setActiveModel(modelId);
    },
    [storeApi]
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="切换模型与 Provider"
          title="切换模型与 Provider"
          className={cn(
            "inline-flex h-8 max-w-44 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors outline-none select-none",
            "hover:bg-muted hover:text-foreground",
            "focus-visible:ring-2 focus-visible:ring-ring/50",
            "data-[state=open]:bg-muted data-[state=open]:text-foreground",
            "disabled:pointer-events-none disabled:opacity-50",
            className
          )}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-emerald-500"
          />
          <span className="truncate font-mono text-[12px] leading-none">
            {activeModel}
          </span>
          <ChevronDown className="size-3.5 shrink-0 opacity-70" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        className="w-64 min-w-64 rounded-xl border border-border bg-popover p-1.5 shadow-lg ring-0"
      >
        {enabledProviders.map((provider, providerIdx) => (
          <React.Fragment key={provider.id}>
            {providerIdx > 0 ? (
              <DropdownMenuSeparator className="my-1.5 bg-border" />
            ) : null}
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex items-center justify-between px-2.5 py-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
                <span>{provider.name}</span>
                <span className="inline-flex items-center gap-1 text-[10px] font-normal text-emerald-600 dark:text-emerald-400">
                  <span className="size-1.5 rounded-full bg-emerald-500" />
                  已启用
                </span>
              </DropdownMenuLabel>

              {provider.models.map((model) => {
                const isSelected = model.id === activeModel;
                return (
                  <DropdownMenuItem
                    key={model.id}
                    onSelect={() => handleSelectModel(model.id)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate font-mono text-xs font-medium">
                        {model.label}
                      </span>
                      {model.description ? (
                        <span className="truncate text-[11px] text-muted-foreground">
                          {model.description}
                        </span>
                      ) : null}
                    </div>
                    <Check
                      className={cn(
                        "size-3.5 shrink-0 transition-opacity",
                        isSelected ? "opacity-100" : "opacity-0"
                      )}
                    />
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
          </React.Fragment>
        ))}

        <DropdownMenuSeparator className="my-1.5 bg-border" />

        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2.5 py-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
            其他 Provider
          </DropdownMenuLabel>

          {placeholderProviders.map((provider) => (
            <DropdownMenuItem
              key={provider.id}
              disabled
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 data-disabled:opacity-55"
            >
              <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-muted-foreground/45"
                />
                <span className="truncate">{provider.name}</span>
              </span>
              <span className="shrink-0 rounded-full border border-border/80 bg-muted/70 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                {provider.placeholderBadge ?? "即将支持"}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
