import type { Metadata } from "next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkbenchStoreProvider } from "@/stores/workbench-store-provider";
import "./globals.css";
import { Roboto_Slab, Public_Sans } from "next/font/google";
import { cn } from "@/lib/utils";

const publicSansHeading = Public_Sans({subsets:['latin'],variable:'--font-heading'});

const robotoSlab = Roboto_Slab({subsets:['latin'],variable:'--font-serif'});

export const metadata: Metadata = {
  title: "CloudForge · 云端编程 Agent",
  description:
    "CloudForge 是一款基于 Next.js + LangGraph + E2B 云端沙箱 + Neon PostgreSQL + DeepSeek 打造的轻量级网页端云端 Coding Agent",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className={cn("font-serif", robotoSlab.variable, publicSansHeading.variable)}>
      <body className="h-screen w-screen overflow-hidden bg-background text-foreground antialiased">
        <TooltipProvider>
          <WorkbenchStoreProvider>{children}</WorkbenchStoreProvider>
        </TooltipProvider>
      </body>
    </html>
  );
}
