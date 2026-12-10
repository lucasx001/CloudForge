import Link from "next/link";
import { ArrowLeft, MessageSquareOff } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function ConversationNotFound() {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-16 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl bg-secondary/70 text-muted-foreground">
        <MessageSquareOff className="size-5" />
      </div>
      <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">
        未找到该会话或无权访问
      </h2>
      <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-muted-foreground">
        该会话可能已被删除，或不属于当前登录的 GitHub 账号。
      </p>
      <Button asChild variant="outline" size="sm" className="mt-5 gap-1.5">
        <Link href="/">
          <ArrowLeft className="size-3.5" />
          返回工作区首页
        </Link>
      </Button>
    </div>
  );
}
