import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { shellQuote } from "@/lib/code-agent/github";
import {
  type SandboxSession,
  resolveRepoPath,
  truncateOutput,
} from "@/lib/sandbox/types";

export function createSandboxTools(session: SandboxSession) {
  const listFilesTool = tool(
    async ({ directory, maxDepth }) => {
      const files = await session.listFiles(directory ?? ".", maxDepth ?? 4);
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
      const targetDir = resolveRepoPath(session.repoDir, directory ?? ".");
      // 优先使用 rg，不存在时降级 grep -rn
      const cmd = [
        `if command -v rg >/dev/null 2>&1; then`,
        `rg -n --no-heading --max-count 5 --glob '!node_modules' --glob '!.git' --glob '!.next' -- ${shellQuote(query)} ${shellQuote(targetDir)} | head -n 60;`,
        `else`,
        `grep -rn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.next -- ${shellQuote(query)} ${shellQuote(targetDir)} | head -n 60;`,
        `fi`,
      ].join(" ");

      const res = await session.exec(cmd, {
        cwd: session.repoDir,
        timeoutMs: 20_000,
      });

      const prefix = `${session.repoDir.replace(/\/$/, "")}/`;
      const output = res.stdout
        .split(/\r?\n/)
        .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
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
      const content = await session.readFile(path);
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

  const editFileTool = tool(
    async ({ path, oldText, newText }) => {
      const current = await session.readFile(path);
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
      await session.writeFile(path, updated);
      return `已成功局部更新 ${path}。`;
    },
    {
      name: "edit_file",
      description:
        "对仓库内已有文件进行精准局部替换（将唯一匹配的 oldText 替换为 newText）。优先使用此工具修改现有文件。",
      schema: z.object({
        path: z.string().min(1).describe("相对仓库根目录的文件路径"),
        oldText: z.string().min(1).describe("文件中必须精确且唯一存在的原始片段"),
        newText: z.string().describe("替换后的新文本"),
      }),
    }
  );

  const writeFileTool = tool(
    async ({ path, content }) => {
      await session.writeFile(path, content);
      return `已成功写入 ${path}（${content.length} 字符）。`;
    },
    {
      name: "write_file",
      description:
        "新建文件或完整覆写文件。仅用于创建新文件或大幅重构小文件，修改大文件请优先用 edit_file。",
      schema: z.object({
        path: z.string().min(1).describe("相对仓库根目录的文件路径"),
        content: z.string().describe("完整文件内容"),
      }),
    }
  );

  const runCommandTool = tool(
    async ({ command, timeoutSeconds }) => {
      const timeoutMs = Math.min(Math.max(timeoutSeconds ?? 60, 5), 120) * 1000;
      const res = await session.exec(command, {
        cwd: session.repoDir,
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
        "在云端沙箱的仓库目录中执行非交互式 Shell 命令（如安装依赖、运行 typecheck / build / test / lint）。不要运行长时间阻塞的 dev server。",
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
      const files = await session.getChangedFiles();
      const diff = await session.getGitDiff();
      if (files.length === 0 && !diff) {
        return "当前工作区没有任何文件改动。";
      }
      const fileSummary = files.map((f) => `${f.status} ${f.path}`).join("\n");
      return truncateOutput(`变更文件：\n${fileSummary}\n\nDiff：\n${diff}`);
    },
    {
      name: "git_diff",
      description: "查看当前沙箱仓库的 git status 和 unified diff，用于提交前自检。",
      schema: z.object({}),
    }
  );

  return [
    listFilesTool,
    searchCodeTool,
    readFileTool,
    editFileTool,
    writeFileTool,
    runCommandTool,
    gitDiffTool,
  ];
}
