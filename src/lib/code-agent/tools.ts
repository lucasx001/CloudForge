import { tool } from "@langchain/core/tools";
import { z } from "zod";
import {
  type SandboxSession,
  VIRTUAL_ATTACHMENTS_DIR,
  isVirtualAttachmentPath,
  resolveReadableSandboxPath,
  shellQuote,
  truncateOutput,
} from "@/lib/sandbox/types";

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
    .max(8)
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
      const end = Math.min(lines.length, endLine ?? start + 249);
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
        "按行号读取仓库中的文件内容（默认最多读取 250 行）。修改任何文件前请先读取确认上下文。",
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
          .describe("结束行号（包含），默认 startLine + 249"),
      }),
    }
  );

  return [listFilesTool, searchCodeTool, readFileTool];
}

function createWriteSandboxTools(session?: SandboxSession) {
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
      const res = await liveSession.exec(command, {
        cwd: liveSession.repoDir,
        timeoutMs,
      });

      const parts = [`exitCode: ${res.exitCode}`];
      if (res.stdout.trim()) {
        parts.push(`stdout:\n${res.stdout.trim()}`);
      }
      if (res.stderr.trim()) {
        parts.push(`stderr:\n${res.stderr.trim()}`);
      }
      return truncateOutput(parts.join("\n\n"));
    },
    {
      name: "run_command",
      description:
        "在云端沙箱的仓库目录中执行非交互式 Shell 命令（如安装依赖、运行 typecheck / build / test / lint）。不要运行长时间阻塞的 dev server（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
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
      const files = await liveSession.getChangedFiles();
      const diff = await liveSession.getGitDiff();
      if (files.length === 0 && !diff) {
        return "当前工作区没有任何文件改动。";
      }
      const fileSummary = files.map((f) => `${f.status} ${f.path}`).join("\n");
      return truncateOutput(`变更文件：\n${fileSummary}\n\nDiff：\n${diff}`);
    },
    {
      name: "git_diff",
      description:
        "查看当前沙箱仓库的 git status 和 unified diff，用于提交前自检（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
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
        "当遇到较复杂的多文件改动或新功能开发时，用于制定并实时更新分步执行计划（pending / in_progress / completed），让用户清晰看到你的规划与推进进度（仅 Agent 编码模式可用，/plan 只读模式禁止调用）。",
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

/**
 * 始终返回顺序严格固定、包含全部 10 个工具的完整工具集（无论当前处于 agent 还是 plan 模式）。
 * 保持每次 LLM 请求的 `tools` JSON Schema 前缀 100% 字节一致，避免模式切换或收尾时触发 Prompt KV Cache 失效；
 * 实际模式权限由 `getModeToolGuardError()` 在工具执行节点严格拦截。
 */
export function createAgentTools(session?: SandboxSession) {
  return [
    ...createReadOnlySandboxTools(session),
    ...createWriteSandboxTools(session),
    createUpdatePlanTool(),
    createSubmitPlanTool(),
    createAskUserQuestionTool(),
  ];
}
