import React, { Suspense } from "react";
import { WorkbenchShell } from "@/components/workbench/workbench-shell";
import { getWorkbenchBootstrapData } from "@/lib/server/workbench-data";
import { WorkbenchStoreProvider } from "@/stores/workbench-store-provider";

async function WorkbenchBootstrapGate({
  children,
}: {
  children: React.ReactNode;
}) {
  const { authState, sessions } = await getWorkbenchBootstrapData();

  return (
    <WorkbenchStoreProvider
      initialAuthState={authState}
      initialSessions={sessions}
    >
      <WorkbenchShell>{children}</WorkbenchShell>
    </WorkbenchStoreProvider>
  );
}

function WorkbenchBootstrapFallback() {
  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background">
      <div className="hidden h-full w-[296px] shrink-0 flex-col bg-sidebar/80 dark:bg-sidebar/35 lg:flex">
        <div className="brand-header-starry h-14 shrink-0" />
        <div className="space-y-2.5 p-3">
          <div className="h-9 w-full animate-pulse rounded-lg bg-secondary/70" />
          <div className="h-16 w-full animate-pulse rounded-lg bg-secondary/50" />
          <div className="h-16 w-full animate-pulse rounded-lg bg-secondary/40" />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="h-14 shrink-0" />
        <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 pt-6">
          <div className="h-10 w-2/3 animate-pulse rounded-xl bg-secondary/60" />
          <div className="h-28 w-full animate-pulse rounded-xl bg-secondary/40" />
        </div>
      </div>
    </div>
  );
}

export default function WorkbenchLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <Suspense fallback={<WorkbenchBootstrapFallback />}>
      <WorkbenchBootstrapGate>{children}</WorkbenchBootstrapGate>
    </Suspense>
  );
}
