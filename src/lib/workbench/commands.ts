import type {
  AgentInterruptPayload,
  SlashCommand,
} from "@/lib/unified-agent/graph";

export interface SlashCommandOption {
  name: SlashCommand;
  command: `/${SlashCommand}`;
  aliases: readonly string[];
  label: string;
  badge: string;
  description: string;
}

export interface QuickExample {
  label: string;
  prompt: string;
}

/**
 * 内置斜杠命令注册表（首期支持 `/plan`，后续可按需扩展更多内置命令）
 */
export const SLASH_COMMANDS: readonly SlashCommandOption[] = [
  {
    name: "plan",
    command: "/plan",
    aliases: ["plan", "规划", "计划"],
    label: "/plan",
    badge: "Plan Mode",
    description:
      "只读探索仓库并生成 implement.md 规划文档供审阅，确认后再开始实施；遇到不明确之处会主动提问",
  },
] as const;

export const QUICK_EXAMPLES: readonly QuickExample[] = [
  {
    label: "探索仓库 · 智能问答",
    prompt: "帮我梳理一下当前仓库的目录结构、核心模块与整体架构",
  },
  {
    label: "/plan · 输出 implement.md 规划",
    prompt: "/plan 为当前项目规划一套自动化测试与 CI 流程",
  },
  {
    label: "直接编码 · 精准修改",
    prompt:
      "阅读 README.md 和 package.json，在 README.md 末尾补充一个「架构亮点」小节总结项目核心能力",
  },
] as const;

// 提升到模块作用域，避免在渲染/调用期间重复构造正则（js-hoist-regexp）
const SLASH_QUERY_REGEX = /^\/([^\s]*)$/;

const SLASH_COMMAND_MATCHERS: ReadonlyArray<{
  name: SlashCommand;
  pattern: RegExp;
}> = [
  { name: "plan", pattern: /^\/(?:plan|规划|计划)(?:\s+([\s\S]*))?$/i },
];

export function matchSlashQuery(inputText: string): string | null {
  const match = SLASH_QUERY_REGEX.exec(inputText);
  return match ? match[1].toLowerCase() : null;
}

export function filterSlashCommands(
  query: string | null,
  commands: readonly SlashCommandOption[] = SLASH_COMMANDS
): readonly SlashCommandOption[] {
  if (query === null) return [];
  if (!query) return commands;
  return commands.filter(
    (cmd) =>
      cmd.name.includes(query) ||
      cmd.aliases.some((alias) => alias.toLowerCase().includes(query)) ||
      cmd.label.toLowerCase().includes(query)
  );
}

export function parseSlashCommand(raw: string): {
  slashCommand: SlashCommand | null;
  content: string;
} {
  const trimmed = raw.trim();
  for (const matcher of SLASH_COMMAND_MATCHERS) {
    const match = matcher.pattern.exec(trimmed);
    if (match) {
      return { slashCommand: matcher.name, content: (match[1] ?? "").trim() };
    }
  }
  return { slashCommand: null, content: trimmed };
}

export function detectActiveSlashCommand(inputText: string): SlashCommand | null {
  const parsed = parseSlashCommand(inputText);
  return parsed.slashCommand;
}

export function getComposerPlaceholder(
  pendingInterrupt: AgentInterruptPayload | null,
  opts?: {
    hasActiveSession?: boolean;
    isInitializingSandbox?: boolean;
    prState?: "open" | "merged" | "closed" | null;
    prNumber?: number | null;
  }
): string {
  if (opts?.hasActiveSession === false) {
    return "请先点击左侧「新建会话」选择一个已授权的 GitHub 仓库...";
  }
  if (opts?.prState === "merged") {
    return opts.prNumber
      ? `PR #${opts.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改`
      : "该会话关联的 PR 已合并，当前会话已完成，禁止继续修改";
  }
  if (opts?.prState === "closed") {
    return opts.prNumber
      ? `PR #${opts.prNumber} 已关闭且沙箱已销毁，请先点击下方按钮 Reopen PR 并重新分配沙箱`
      : "关联的 PR 已关闭，请先 Reopen PR 并重新分配沙箱后再继续";
  }
  if (opts?.isInitializingSandbox) {
    return "正在 E2B 云端初始化当前会话的沙箱与代码仓库，请稍候...";
  }
  if (pendingInterrupt?.kind === "clarification") {
    return "请先在上方回答 Agent 提出的问题（选择 A/B/C 选项或输入补充说明）...";
  }
  if (pendingInterrupt?.kind === "plan_review") {
    return "请先审阅上方生成的 implement.md 文档（确认实施 / 提出修改意见 / 暂不实施）...";
  }
  if (pendingInterrupt?.kind === "publish_pr") {
    return pendingInterrupt.existingPrNumber
      ? `请先在右侧审阅 Diff（推送更新到 PR #${pendingInterrupt.existingPrNumber} / 继续修改 / 暂不推送）...`
      : "请先在右侧完成 Diff 审阅（创建 PR / 继续修改 / 暂不推送）...";
  }
  if (opts?.prState === "open" && opts.prNumber) {
    return `PR #${opts.prNumber} 开启中，可直接继续提出修改意见以更新该 PR...`;
  }
  return "直接提问、排查问题或下达改代码指令（输入 /plan 先输出 implement.md 规划）...";
}
