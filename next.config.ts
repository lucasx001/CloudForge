import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    optimizePackageImports: ["lucide-react"],
    // 启用 Next.js Client Router Cache（动态路由 30s / 静态 180s），配合 `"use cache"` 与 `partialPrefetching` 实现 Gemini 式会话秒切
    staleTimes: {
      dynamic: 30,
      static: 180,
    },
  },
};

export default nextConfig;
