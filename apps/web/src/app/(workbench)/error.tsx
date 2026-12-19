"use client";

import { AlertTriangle, RotateCcw } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";

export default function WorkbenchError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[WorkbenchError]", error);
  }, [error]);

  return (
    <div className="flex h-screen w-screen flex-col items-center justify-center bg-background px-4 text-center text-foreground">
      <div className="flex size-12 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
        <AlertTriangle className="size-5" />
      </div>
      <h2 className="mt-4 text-base font-semibold tracking-tight">
        加载工作台数据时连接异常
      </h2>
      <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
        可能是 Neon 数据库冷启动超时或网络瞬时波动导致。点击下方按钮即可重新加载。
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={reset}
        className="mt-5 gap-1.5"
      >
        <RotateCcw className="size-3.5" />
        重新加载
      </Button>
    </div>
  );
}
