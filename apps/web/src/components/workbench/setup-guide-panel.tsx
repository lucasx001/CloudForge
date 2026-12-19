"use client";

import React from "react";

const REQUIRED_ENV_VARS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "APP_ENCRYPTION_SECRET",
] as const;

const ENV_VAR_LIST_JSX = (
  <>
    {REQUIRED_ENV_VARS.map((name, idx) => (
      <React.Fragment key={name}>
        {idx > 0 ? "、" : null}
        <code className="rounded border border-border bg-background px-1 py-0.5 font-mono text-[11px] text-foreground">
          {name}
        </code>
      </React.Fragment>
    ))}
  </>
);

const GITHUB_NEW_APP_LINK = (
  <a
    href="https://github.com/settings/apps/new"
    target="_blank"
    rel="noopener noreferrer"
    className="text-foreground underline underline-offset-4 hover:opacity-80"
  >
    https://github.com/settings/apps/new
  </a>
);

export interface SetupGuidePanelProps {
  missingVars: readonly string[];
  callbackUrl: string;
}

export const SetupGuidePanel = React.memo(function SetupGuidePanel({
  missingVars,
  callbackUrl,
}: SetupGuidePanelProps) {
  return (
    <div className="border-b border-border bg-secondary/40 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
      <div className="mb-1.5 font-medium text-foreground">
        云端持久化与 GitHub App 配置清单（缺少：{missingVars.join("、")}）
      </div>
      <div>1. 前往 {GITHUB_NEW_APP_LINK} 创建 GitHub App：</div>
      <div className="mt-1 rounded-md border border-border bg-background px-3 py-2 font-mono text-[11px] text-foreground">
        • Callback URL: {callbackUrl}
        <br />• Setup URL: {callbackUrl}（勾选 Redirect on update &amp; Request
        user authorization during installation）
        <br />• Repository permissions: Contents = Read and write，Pull requests
        = Read and write
      </div>
      <div className="mt-2">
        2. 在 Neon（或 Vercel Marketplace → Neon）创建 Postgres 数据库获取{" "}
        <code className="rounded border border-border bg-background px-1 py-0.5 font-mono text-[11px] text-foreground">
          DATABASE_URL
        </code>
        ，连同 {ENV_VAR_LIST_JSX} 填入环境变量或本地{" "}
        <code className="rounded border border-border bg-background px-1 py-0.5 font-mono text-[11px] text-foreground">
          .env.local
        </code>
        。
      </div>
    </div>
  );
});
