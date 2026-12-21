import type { Metadata } from "next";
import { Public_Sans, Roboto_Slab } from "next/font/google";
import { QueryProvider } from "@/components/providers/query-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { THEME_INIT_SCRIPT } from "@/lib/workbench/theme";
import "./globals.css";

const publicSansHeading = Public_Sans({
  subsets: ["latin"],
  variable: "--font-heading",
});

const robotoSlab = Roboto_Slab({
  subsets: ["latin"],
  variable: "--font-serif",
});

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
    <html
      lang="zh-CN"
      suppressHydrationWarning
      className={cn(
        "font-serif",
        robotoSlab.variable,
        publicSansHeading.variable
      )}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body
        suppressHydrationWarning
        className="h-screen w-screen overflow-hidden bg-background text-foreground antialiased"
      >
        <QueryProvider>
          <TooltipProvider>{children}</TooltipProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
