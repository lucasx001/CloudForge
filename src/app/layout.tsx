import type { Metadata } from "next";
import "./globals.css";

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
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
