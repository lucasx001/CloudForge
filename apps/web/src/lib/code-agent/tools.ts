import { tool } from "@langchain/core/tools";
import { z } from "zod";
import {
  type SandboxSession,
  VIRTUAL_ATTACHMENTS_DIR,
  isVirtualAttachmentPath,
  redactSecrets,
  resolveReadableSandboxPath,
  shellQuote,
  truncateOutput,
} from "@cloudforge/sandbox/types";

export interface AgentToolsRuntimeContext {
  githubToken?: string;
  baseBranch?: string;
  workBranch?: string;
}

const GIT_REMOTE_COMMAND_REGEX =
  /\bgit\b[^;&|\n]*\b(push|fetch|pull|ls-remote|clone)\b/i;
const GIT_PUSH_COMMAND_REGEX = /\bgit\b[^;&|\n]*\bpush\b/i;
const GIT_DRY_RUN_FLAG_REGEX = /(?:^|\s)(?:--dry-run|-n)(?=\s|$)/;
/**
 * 一旦命令中出现 shell 组合符（; && || | &）、子命令替换（$( 与反引号）、换行或输出重定向，
 * 就认为「凭证注入不安全」：因为凭证若进入整条 shell 的环境或参数，任何后续子命令/程序都能读到它。
 */
const SHELL_COMPOUND_COMMAND_REGEX = /[;&|`\n\r><]|\$\(/;
/** 只有命令行首个可执行 token 就是 git 本身（如 `git push origin HEAD`）时才允许前置 `-c` 凭证参数 */
const LEADING_GIT_TOKEN_REGEX = /^(\s*)git(?=\s|$)/;

export interface GitAuthRuntime {
  /** 已由 shellQuote 处理过的 `-c` 配置参数片段，仅可拼在 git 可执行文件之后、子命令之前 */
  args: string[];
  /** 仅包含非敏感开关（禁用交互式提示），绝不承载任何凭证 */
  envs: Record<string, string>;
  /** 需要在工具输出中脱敏的敏感串 */
  secrets: string[];
  /** 可直接接在 shell 中 `git` 之后的命令前缀，例如 `git -c '...' -c 'push.default=current'` */
  prefix: string;
}

/**
 * 构建「只作用于单条 git 子命令」的 GitHub 凭证参数。
 *
 * 安全不变量：Installation Token 只以 `git -c http.<repoUrl>.extraHeader=...` 命令行参数形式
 * 传递给这一条 git 进程，绝不写入 `.git/config`、DB、state、日志，也不再通过
 * `GIT_CONFIG_VALUE_*` 之类的进程级环境变量下发（那样整条 shell 的任何子命令都能读到 Token）。
 */
export function buildGitAuthRuntime(
  githubToken?: string
): GitAuthRuntime | null {
  const token = githubToken?.trim();
  if (!token) return null;
  const basicAuth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const extraHeader = `AUTHORIZATION: basic ${basicAuth}`;
  const args = [
    shellQuote(`http.https://github.com/.extraHeader=${extraHeader}`),
    shellQuote("push.default=current"),
  ];
  return {
    args,
    envs: { GIT_TERMINAL_PROMPT: "0" },
    secrets: [token, encodeURIComponent(token), basicAuth, extraHeader],
    prefix: ["git", ...args].join(" "),
  };
}

/**
 * 把单条 git 命令改写为 `git -c '<凭证>' ... <子命令>`，让凭证只绑定这条 git 进程。
 * 检测到组合命令 / 重定向 / 非 git 开头时返回 null，由调用方直接拒绝注入凭证
 * （宁可拒绝，也绝不退回进程级环境变量方案）。
 */
export function injectGitAuthArgs(
  command: string,
  gitAuth: GitAuthRuntime
): string | null {
  if (SHELL_COMPOUND_COMMAND_REGEX.test(command)) return null;
  if (!LEADING_GIT_TOKEN_REGEX.test(command)) return null;
  return command.replace(
    LEADING_GIT_TOKEN_REGEX,
    (_match, leadingWhitespace: string) =>
      `${leadingWhitespace}${gitAuth.prefix}`
  );
}

const ClarificationOptionSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(4)
    .describe("选项标识，按顺序使用 A、B、C、D 等大写字母"),
  label: z.string().min(1).describe("简洁明确的选项标题"),
  description: z
    .string()
    .optional()
    .describe("该选项的核心实现思路、优缺点或影响说明"),
});

const ClarificationQuestionSchema = z.object({
  id: z.string().min(1).describe("问题唯一标识，如 q1、q2"),
  question: z.string().min(1).describe("需要用户决策的具体问题"),
  options: z
    .array(ClarificationOptionSchema)
    .min(2)
    .max(5)
    .describe("供用户选择的 A/B/C 等候选方案（至少 2 个）"),
  allowMultiple: z
    .boolean()
    .optional()
    .default(false)
    .describe("是否允许用户多选，默认 false（单选）"),
});

export const AskUserQuestionArgsSchema = z.object({
  title: z
    .string()
    .optional()
    .describe("本次澄清提问的简短主题，例如：确认认证方案与交互细节"),
  context: z
    .string()
    .optional()
    .describe("简短说明为什么需要用户确认这些决策（可选）"),
  questions: z
    .array(ClarificationQuestionSchema)
    .min(1)
    .max(4)
    .describe("1 到 4 个需要用户选择的澄清问题"),
});

const UpdatePlanStepSchema = z.object({
  title: z.string().min(1).describe("步骤简述"),
  status: z
    .enum(["pending", "in_progress", "completed"])
    .describe("步骤状态：pending / in_progress / completed"),
});

export const UpdatePlanArgsSchema = z.object({
  title: z.string().optional().describe("计划标题（可选）"),
  steps: z
    .array(UpdatePlanStepSchema)
    .min(1)
    .max(12)
    .describe("当前任务的有序执行步骤及最新状态"),
});

export const SubmitPlanArgsSchema = z.object({
  title: z.string().min(1).describe("规划方案标题"),
  summary: z
    .string()
    .min(1)
    .describe("一两句话概述本方案的核心思路与改动范围"),
  content: z
    .string()
    .min(1)
    .describe(
      "完整的 implement.md Markdown 文档内容（包含背景目标、代码现状分析、架构与详细改动方案、涉及文件清单、验证计划、风险与权衡）"
    ),
});

export const SubagentRoleSchema = z.enum([
  "explore",
  "reviewer",
  "verifier",
  "coder",
]);
export type SubagentRole = z.infer<typeof SubagentRoleSchema>;

export const SubagentModelTierSchema = z.enum(["inherit", "fast"]);
export type SubagentModelTier = z.infer<typeof SubagentModelTierSchema>;

export const LoadSkillArgsSchema = z.object({
  name: z
    .string()
    .min(1)
    .describe("仓库中可用的 Skill 名称（来自工作区 <available-skills> 目录）"),
  reference: z
    .string()
    .optional()
    .describe(
      "可选：该 Skill 目录下的细分参考文件相对路径（如 rules/async-parallel.md），用于按需读取具体编码规范"
    ),
});

export const DelegateSubagentArgsSchema = z.object({
  role: SubagentRoleSchema.describe(
    "子代理角色：explore（只读代码调研，/plan 与 agent 可用）、reviewer（只读评审排查，/plan 与 agent 可用）、verifier（只读+运行测试/typecheck/lint，仅 agent 可用）、coder（独立子模块编码实现，仅 agent 可用）"
  ),
  title: z
    .string()
    .min(1)
    .max(80)
    .describe("简短任务标题（展示在前端子任务卡片标题栏）"),
  prompt: z
    .string()
    .min(10)
    .describe(
      "清晰自包含的子任务说明书（子代理看不到主对话历史，必须写清目标、范围与期望返回格式）"
    ),
  scopePaths: z
    .array(z.string().min(1))
    .max(10)
    .optional()
    .describe("建议聚焦的相对目录或文件路径列表，减少无效扫描"),
  modelTier: SubagentModelTierSchema.optional().describe(
    "模型档位：fast 使用轻量快速模型（explore 默认），inherit 继承当前会话模型（reviewer/verifier/coder 默认）"
  ),
  skills: z
    .array(z.string().min(1))
    .max(4)
    .optional()
    .describe("可选：明确要求该子代理必须遵循的仓库 Skill 名称列表"),
  planStepIndex: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe(
      "可选（Agent 编码模式）：绑定当前 update_plan 执行计划中对应的步骤序号（从 1 开始）。填写后，该子代理启动时自动将该步骤标为 in_progress，成功完成时自动标为 completed 并实时推送到前端（多个子代理绑定同一步骤时，等全部均顺利完成后再标为 completed）"
    ),
});

export function isReadOnlySubagentRole(role: SubagentRole): boolean {
  return role === "explore" || role === "reviewer";
}

export function getSubagentRoleModeGuardError(
  role: SubagentRole,
  mode: "agent" | "plan"
): string | null {
  if (mode === "plan" && !isReadOnlySubagentRole(role)) {
    return `当前处于 /plan 只读规划模式，禁止派发写/命令类子代理角色 ${role}。在 /plan 模式下仅允许派发只读角色 explore 或 reviewer。`;
  }
  return null;
}

const PLAN_MODE_FORBIDDEN_TOOLS = new Set<string>([
  "edit_file",
  "write_file",
  "run_command",
  "git_diff",
  "update_plan",
]);

const AGENT_MODE_FORBIDDEN_TOOLS = new Set<string>(["submit_plan"]);

/**
 * 统一工具集模式下（所有模式绑定完全一致的工具 Schema 以保护 Prompt KV Cache 前缀），
 * 在工具执行期强制校验当前模式权限。
 */
export function getModeToolGuardError(
  toolName: string,
  mode: "agent" | "plan"
): string | null {
  if (mode === "plan" && PLAN_MODE_FORBIDDEN_TOOLS.has(toolName)) {
    return `当前处于 /plan 只读规划模式，禁止调用 ${toolName}。请仅使用只读工具（list_files / search_code / read_file）或 ask_user_question 完成调研，信息充分后调用 submit_plan 提交完整的 implement.md 规划文档。`;
  }
  if (mode === "agent" && AGENT_MODE_FORBIDDEN_TOOLS.has(toolName)) {
    return "当前处于 Agent 编码模式，禁止调用 submit_plan（该工具仅用于 /plan 只读规划模式）。如需分步规划请调用 update_plan，或直接实施代码改动并向用户回复结果。";
  }
  return null;
}

function requireSandboxSession(
  session: SandboxSession | undefined,
  toolName: string
): SandboxSession {
  if (!session) {
    throw new Error(`当前上下文未绑定活跃沙箱，无法执行工具 ${toolName}。`);
  }
  return session;
}

function createReadOnlySandboxTools(session?: SandboxSession) {
  const listFilesTool = tool(
    async ({ directory, maxDepth }) => {
      const liveSession = requireSandboxSession(session, "list_files");
      const files = await liveSession.listFiles(directory ?? ".", maxDepth ?? 4);
      if (files.length === 0) {
        return "（目录下未找到文件）";
      }
      return files.join("\n");
    },
    {
      name: "list_files",
      description:
        "列出仓库目录中的文件路径（自动忽略 node_modules、.git、.next 等目录）。用于快速了解项目结构。",
      schema: z.object({
        directory: z
          .string()
          .optional()
          .describe("相对仓库根目录的子目录路径，默认 '.'"),
        maxDepth: z
          .number()
          .int()
          .min(1)
          .max(6)
          .optional()
          .describe("最大遍历深度，默认 4"),
      }),
    }
  );

  const searchCodeTool = tool(
    async ({ query, directory }) => {
      const liveSession = requireSandboxSession(session, "search_code");
      const { absPath: targetDir } = resolveReadableSandboxPath(
        liveSession.repoDir,
        directory ?? ".",
        liveSession.attachmentsDir
      );
      // 优先使用 rg，不存在时降级 grep -rn
      const cmd = [
        `if command -v rg >/dev/null 2>&1; then`,
        `rg -n --no-heading --max-count 5 --glob '!node_modules' --glob '!.git' --glob '!.next' -- ${shellQuote(query)} ${shellQuote(targetDir)} | head -n 60;`,
        `else`,
        `grep -rn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.next -- ${shellQuote(query)} ${shellQuote(targetDir)} | head -n 60;`,
        `fi`,
      ].join(" ");

      const res = await liveSession.exec(cmd, {
        cwd: liveSession.repoDir,
        timeoutMs: 20_000,
      });

      const repoPrefix = `${liveSession.repoDir.replace(/\/$/, "")}/`;
      const attachPrefix = `${liveSession.attachmentsDir.replace(/\/$/, "")}/`;
      const output = res.stdout
        .split(/\r?\n/)
        .map((line) => {
          if (line.startsWith(repoPrefix)) {
            return line.slice(repoPrefix.length);
          }
          if (line.startsWith(attachPrefix)) {
            return `${VIRTUAL_ATTACHMENTS_DIR}/${line.slice(attachPrefix.length)}`;
          }
          return line;
        })
        .join("\n")
        .trim();

      return output || `未在代码中找到匹配 "${query}" 的内容。`;
    },
    {
      name: "search_code",
      description:
        "在仓库代码中搜索关键词或符号，返回文件路径、行号与匹配行（最多 60 条）。",
      schema: z.object({
        query: z.string().min(1).describe("要搜索的文本或正则表达式"),
        directory: z
          .string()
          .optional()
          .describe("限定搜索的子目录路径，默认整个仓库"),
      }),
    }
  );

  const readFileTool = tool(
    async ({ path, startLine, endLine }) => {
      const liveSession = requireSandboxSession(session, "read_file");
      const content = await liveSession.readFile(path);
      const lines = content.split(/\r?\n/);
      const start = Math.max(1, startLine ?? 1);
      const end = Math.min(lines.length, endLine ?? start + 399);
      const sliced = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");

      const header = `[${path}] 显示第 ${start}-${end} 行（共 ${lines.length} 行）`;
      return truncateOutput(`${header}\n${sliced}`);
    },
    {
      name: "read_file",
      description:
        "按行号读取仓库中的文件内容（默认最多读取 400 行）。修改任何文件前请先读取确认上下文。",
      schema: z.object({
        path: z.string().min(1).describe("相对仓库根目录的文件路径"),
        startLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("起始行号（从 1 开始），默认 1"),
        endLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("结束行号（包含），默认 startLine + 399"),
      }),
    }
  );

  return [listFilesTool, searchCodeTool, readFileTool];
}

function createWriteSandboxTools(
  session?: SandboxSession,
  runtimeCtx?: AgentToolsRuntimeContext
) {
  const editFileTool = tool(
    async ({ path, oldText, newText }) => {
      if (isVirtualAttachmentPath(path)) {
        return `编辑失败：${VIRTUAL_ATTACHMENTS_DIR} 为只读附件隔离目录，不可直接编辑。`;
      }
      const liveSession = requireSandboxSession(session, "edit_file");
      const current = await liveSession.readFile(path);
      const firstIdx = current.indexOf(oldText);
      if (firstIdx === -1) {
        return `编辑失败：在 ${path} 中未找到完全匹配的 oldText，请先调用 read_file 核对精确文本和缩进。`;
      }
      const secondIdx = current.indexOf(oldText, firstIdx + oldText.length);
      if (secondIdx !== -1) {
        return `编辑失败：oldText 在 ${path} 中出现了多次，请提供包含更多前后上下文的唯一片段。`;
      }

      const updated =
        current.slice(0, firstIdx) +
        newText +
        current.slice(firstIdx + oldText.length);
      await liveSession.writeFile(path, updated);
      return `已成功局部更新 ${path}。`;
    },
    {
      name: "edit_file",
      description:
        "对仓库内已有文件进行精准局部替换（将唯一匹配的 oldText 替换为 newText）。优先使用此工具修改现有文件（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
      schema: z.object({
        path: z.string().min(1).describe("相对仓库根目录的文件路径"),
        oldText: z.string().min(1).describe("文件中必须精确且唯一存在的原始片段"),
        newText: z.string().describe("替换后的新文本"),
      }),
    }
  );

  const writeFileTool = tool(
    async ({ path, content }) => {
      if (isVirtualAttachmentPath(path)) {
        return `写入失败：${VIRTUAL_ATTACHMENTS_DIR} 为只读附件隔离目录，不可直接写入。`;
      }
      const liveSession = requireSandboxSession(session, "write_file");
      await liveSession.writeFile(path, content);
      return `已成功写入 ${path}（${content.length} 字符）。`;
    },
    {
      name: "write_file",
      description:
        "新建文件或完整覆写文件。仅用于创建新文件或大幅重构小文件，修改大文件请优先用 edit_file（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
      schema: z.object({
        path: z.string().min(1).describe("相对仓库根目录的文件路径"),
        content: z.string().describe("完整文件内容"),
      }),
    }
  );

  const runCommandTool = tool(
    async ({ command, timeoutSeconds }) => {
      const liveSession = requireSandboxSession(session, "run_command");
      const timeoutMs = Math.min(Math.max(timeoutSeconds ?? 60, 5), 120) * 1000;
      const isGitRemote = GIT_REMOTE_COMMAND_REGEX.test(command);
      const isGitPush = GIT_PUSH_COMMAND_REGEX.test(command);

      if (isGitPush && !runtimeCtx?.githubToken?.trim()) {
        return "exitCode: 1\n\nstderr:\n当前仓库未获得 GitHub App 写权限授权，无法执行 git push。请提醒用户先通过 GitHub App 授权该仓库。";
      }

      const gitAuth = isGitRemote
        ? buildGitAuthRuntime(runtimeCtx?.githubToken)
        : null;

      // 凭证只通过 `git -c ...` 前置到单条 git 子命令，绝不注入整条 shell 环境变量
      let effectiveCommand = command;
      if (gitAuth) {
        const injected = injectGitAuthArgs(command, gitAuth);
        if (!injected) {
          return "exitCode: 1\n\nstderr:\n检测到组合命令，出于安全考虑不为其注入 GitHub 凭证；请把 git 命令单独执行（不要与其他命令通过 ; && || | & 、重定向 > < 、换行或子命令替换 $( ) ` 组合）。";
        }
        effectiveCommand = injected;
      }

      const res = await liveSession.exec(effectiveCommand, {
        cwd: liveSession.repoDir,
        timeoutMs,
        ...(gitAuth ? { envs: gitAuth.envs } : {}),
      });

      // 当 Agent 通过 run_command 成功执行非 dry-run 的 git push 时，根据远端真实分支头同步 refs/cloudforge/pushed
      if (
        isGitPush &&
        res.exitCode === 0 &&
        gitAuth &&
        !GIT_DRY_RUN_FLAG_REGEX.test(command)
      ) {
        const targetBranch = runtimeCtx?.workBranch?.trim();
        // 同步 refs 时需要再次访问远端，凭证同样以 `git -c` 前缀限定到每个 git 进程
        const gitCmd = gitAuth.prefix;
        const syncCmd = targetBranch
          ? [
              `REMOTE_SHA=$(${gitCmd} ls-remote origin ${shellQuote(`refs/heads/${targetBranch}`)} 2>/dev/null | awk 'NR==1 {print $1}')`,
              `if [ -n "$REMOTE_SHA" ] && ${gitCmd} cat-file -e "$REMOTE_SHA^{commit}" 2>/dev/null; then ${gitCmd} update-ref refs/cloudforge/pushed "$REMOTE_SHA" && ${gitCmd} update-ref refs/cloudforge/base "$REMOTE_SHA"; fi`,
            ].join(" ; ")
          : [
              `CUR_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)`,
              `if [ -n "$CUR_BRANCH" ] && [ "$CUR_BRANCH" != "HEAD" ]; then`,
              `  REMOTE_SHA=$(${gitCmd} ls-remote origin "refs/heads/$CUR_BRANCH" 2>/dev/null | awk 'NR==1 {print $1}');`,
              `  if [ -n "$REMOTE_SHA" ] && ${gitCmd} cat-file -e "$REMOTE_SHA^{commit}" 2>/dev/null; then ${gitCmd} update-ref refs/cloudforge/pushed "$REMOTE_SHA" && ${gitCmd} update-ref refs/cloudforge/base "$REMOTE_SHA"; fi;`,
              `fi`,
            ].join(" ");
        await liveSession
          .exec(syncCmd, {
            cwd: liveSession.repoDir,
            timeoutMs: 15_000,
            envs: gitAuth.envs,
          })
          .catch(() => {});
      }

      // 注意：凭证已改为 `git -c` 参数下发，不再存在 GIT_CONFIG_VALUE_* 历史残留值；secrets 覆盖
      // 原始 token、URL 编码 token、base64 basic auth 与完整 AUTHORIZATION 头
      const redactList = gitAuth?.secrets ?? [];
      const safeStdout = redactSecrets(res.stdout.trim(), redactList);
      const safeStderr = redactSecrets(res.stderr.trim(), redactList);

      const parts = [`exitCode: ${res.exitCode}`];
      if (safeStdout) {
        parts.push(`stdout:\n${safeStdout}`);
      }
      if (safeStderr) {
        parts.push(`stderr:\n${safeStderr}`);
      }
      return truncateOutput(parts.join("\n\n"));
    },
    {
      name: "run_command",
      description:
        "在云端沙箱的仓库目录中执行非交互式 Shell 命令（如安装依赖、运行 typecheck / build / test / lint，或按用户明确要求执行 git commit / git push）。不要运行长时间阻塞的 dev server（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
      schema: z.object({
        command: z.string().min(1).describe("要执行的 bash 命令"),
        timeoutSeconds: z
          .number()
          .int()
          .min(5)
          .max(120)
          .optional()
          .describe("命令超时秒数，默认 60，最大 120"),
      }),
    }
  );

  const gitDiffTool = tool(
    async () => {
      const liveSession = requireSandboxSession(session, "git_diff");
      const snap = await liveSession.getDiffSnapshot({
        baseBranch: runtimeCtx?.baseBranch,
        workBranch: runtimeCtx?.workBranch,
      });

      const hasLocal =
        snap.localChangedFiles.length > 0 || Boolean(snap.localDiff.trim());
      const hasBranch =
        snap.branchChangedFiles.length > 0 || Boolean(snap.branchDiff.trim());

      if (!hasLocal && !hasBranch) {
        return "当前工作区与当前分支均没有任何文件改动。";
      }

      const sections: string[] = [];
      if (hasLocal) {
        const localSummary = snap.localChangedFiles
          .map((f) => `${f.status} ${f.path}`)
          .join("\n");
        sections.push(
          `【待提交的本地工作区变更（对比 HEAD）】\n${localSummary}\n\nDiff：\n${snap.localDiff}`
        );
      } else {
        sections.push("【待提交的本地工作区变更（对比 HEAD）】\n当前工作区干净（0 个未提交文件）。");
      }

      if (snap.branchCommitCount > 0 || snap.unpushedCommitCount > 0) {
        const branchSummary = snap.branchChangedFiles
          .map((f) => `${f.status} ${f.path}`)
          .join("\n");
        sections.push(
          `【分支全量变更摘要（相对 ${runtimeCtx?.baseBranch || "主分支"}：共 ${snap.branchCommitCount} 个提交，其中 ${snap.unpushedCommitCount} 个未推送）】\n${branchSummary}`
        );
      }

      return truncateOutput(sections.join("\n\n"));
    },
    {
      name: "git_diff",
      description:
        "查看当前沙箱仓库的本地未提交变更与分支全量变更摘要，用于提交前自检（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
      schema: z.object({}),
    }
  );

  return [editFileTool, writeFileTool, runCommandTool, gitDiffTool];
}

function createAskUserQuestionTool() {
  return tool(
    async () => "等待用户回答中...",
    {
      name: "ask_user_question",
      description:
        "当规划或写代码遇到需求不明确、存在多种技术/交互方案需要用户拍板时，主动暂停并向用户提问，给出清晰的 A/B/C 等候选选项。收到用户反馈后再继续规划或实施。",
      schema: AskUserQuestionArgsSchema,
    }
  );
}

function createUpdatePlanTool() {
  return tool(
    async ({ steps }) =>
      `已更新任务执行计划（共 ${steps.length} 步，已完成 ${steps.filter((s) => s.status === "completed").length} 步）。`,
    {
      name: "update_plan",
      description:
        "当遇到较复杂的多文件改动或新功能开发时，用于制定并实时更新分步执行计划（pending / in_progress / completed），让用户清晰看到你的规划与推进进度（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。该工具不消耗步数预算，可与读写/命令工具在同一轮并行调用：进入下一步前将其标为 in_progress（普通编码模式下同一时刻保持最多 1 个 in_progress），完成核验后立即标为 completed；输出最终总结前请将所有已完成步骤全部更新为 completed。",
      schema: UpdatePlanArgsSchema,
    }
  );
}

function createSubmitPlanTool() {
  return tool(
    async ({ title }) =>
      `已生成 implement.md 规划文档（${title}），等待用户审阅确认。`,
    {
      name: "submit_plan",
      description:
        "仅在 /plan 规划模式下可用：完成代码探索和必要澄清后，提交完整的 implement.md 实施规划文档供用户审阅。调用此工具后将暂停等待用户决定确认实施或继续修改规划。",
      schema: SubmitPlanArgsSchema,
    }
  );
}

function createDelegateSubagentTool() {
  return tool(
    async ({ title }) => `已派发子代理任务（${title}）...`,
    {
      name: "delegate_subagent",
      description:
        "将独立的代码调研、评审、子模块编码或测试验证任务委派给拥有隔离上下文的子代理执行。同轮可一次发出多个只读调用（explore/reviewer）实现并行调研；请合并为 2~4 个粗粒度且边界清晰的任务并尽量指定 scopePaths，避免过度拆分或重复派发；若在 Agent 编码模式下已调用 update_plan 制定计划，请尽量填写对应的 planStepIndex（从 1 开始）以便子代理执行期间自动实时更新计划进度；子代理看不到主对话历史，必须在 prompt 中写清任务背景与期望返回格式。/plan 模式下仅允许 explore 与 reviewer。",
      schema: DelegateSubagentArgsSchema,
    }
  );
}

function createLoadSkillTool() {
  return tool(
    async ({ name, reference }) =>
      reference
        ? `当前上下文未注入仓库 Skill 索引，无法加载 ${name} (${reference})。`
        : `当前上下文未注入仓库 Skill 索引，无法加载 ${name}。`,
    {
      name: "load_skill",
      description:
        "按需加载仓库中发现的 Agent Skill（Level-2 主文档 SKILL.md，或通过 reference 读取该 Skill 目录下的 Level-3 细分规范文件如 rules/async-parallel.md）。在 /plan 规划与 agent 编码模式下均可调用。",
      schema: LoadSkillArgsSchema,
    }
  );
}

/**
 * 为不同角色的子代理构建受限工具集：
 * - 始终硬剔除 `delegate_subagent`、`ask_user_question`、`update_plan`、`submit_plan`（maxDepth = 1，禁止嵌套中断）；
 * - 全部角色均保留只读工具与 `load_skill`；
 * - 绝不向子代理注入 `githubToken`，防止子代理绕过审阅直接执行远端 `git push`。
 */
export function createSubagentTools(
  role: SubagentRole,
  session?: SandboxSession,
  runtimeCtx?: Pick<AgentToolsRuntimeContext, "baseBranch" | "workBranch">
) {
  const readOnlyTools = [
    ...createReadOnlySandboxTools(session),
    createLoadSkillTool(),
  ];
  if (role === "explore" || role === "reviewer") {
    return readOnlyTools;
  }

  const safeRuntimeCtx: AgentToolsRuntimeContext = {
    baseBranch: runtimeCtx?.baseBranch,
    workBranch: runtimeCtx?.workBranch,
  };
  const writeTools = createWriteSandboxTools(session, safeRuntimeCtx);

  if (role === "verifier") {
    // verifier 仅允许只读工具 + load_skill + run_command + git_diff，禁止 edit_file / write_file
    return [
      ...readOnlyTools,
      ...writeTools.filter(
        (t) => t.name === "run_command" || t.name === "git_diff"
      ),
    ];
  }

  // coder 允许全部沙箱读写工具 + load_skill，但不含编排/提问/规划/远端推送能力
  return [...readOnlyTools, ...writeTools];
}

/**
 * 始终返回顺序严格固定、包含全部 12 个工具的完整工具集（无论当前处于 agent 还是 plan 模式）。
 * 保持每次 LLM 请求的 `tools` JSON Schema 前缀 100% 字节一致，避免模式切换或收尾时触发 Prompt KV Cache 失效；
 * 实际模式权限由 `getModeToolGuardError()` / `getSubagentRoleModeGuardError()` 在工具执行节点严格拦截。
 */
export function createAgentTools(
  session?: SandboxSession,
  runtimeCtx?: AgentToolsRuntimeContext
) {
  return [
    ...createReadOnlySandboxTools(session),
    ...createWriteSandboxTools(session, runtimeCtx),
    createLoadSkillTool(),
    createUpdatePlanTool(),
    createSubmitPlanTool(),
    createAskUserQuestionTool(),
    createDelegateSubagentTool(),
  ];
}
