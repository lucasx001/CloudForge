export default function ConversationLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-4 pt-6 pb-6">
        {/* User message skeleton */}
        <div className="ml-auto flex w-full max-w-[68%] flex-col items-end gap-2">
          <div className="h-11 w-full animate-pulse rounded-xl bg-secondary/70" />
        </div>

        {/* Assistant response skeleton */}
        <div className="flex w-full flex-col gap-3">
          <div className="h-9 w-56 animate-pulse rounded-lg bg-secondary/50" />
          <div className="space-y-2.5 rounded-xl bg-secondary/35 p-4">
            <div className="h-4 w-[92%] animate-pulse rounded bg-secondary/70" />
            <div className="h-4 w-[78%] animate-pulse rounded bg-secondary/70" />
            <div className="h-4 w-[64%] animate-pulse rounded bg-secondary/60" />
          </div>
        </div>

        {/* Follow-up turn skeleton */}
        <div className="ml-auto flex w-full max-w-[52%] flex-col items-end gap-2">
          <div className="h-10 w-full animate-pulse rounded-xl bg-secondary/60" />
        </div>
      </div>
    </div>
  );
}
