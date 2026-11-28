import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import {
  END,
  type LangGraphRunnableConfig,
  MessagesValue,
  START,
  StateGraph,
  StateSchema,
  interrupt,
} from "@langchain/langgraph";
import { z } from "zod";
import {
  cloneRepoInSandbox,
  parseGitHubRepoUrl,
  pushBranchAndCreatePr,
  resolveGitHubToken,
} from "@/lib/code-agent/github";
import { createSandboxTools } from "@/lib/code-agent/tools";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import {
  DEFAULT_CHAT_SYSTEM_PROMPT,
  createDeepSeekModel,
  resolveDeepSeekModel,
} from "@/lib/llm/deepseek";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  createSandboxSession,
  destroySandboxSession,
  getOrConnectSandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import { type ChangedFileEntry, truncateOutput } from "@/lib/sandbox/types";

export type RequestedMode = "auto" | "chat" | "plan" | "code";
export type ResolvedMode = "chat" | "plan" | "code";

export const DEFAULT_MAX_CODE_STEPS = 12;

export interface SolvedStep {
  step: string;
  result: string;
}

export interface PublishInterruptPayload {
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  changedFiles: ChangedFileEntry[];
  diff: string;
  summary: string;
  hasGithubToken: boolean;
}

export interface PublishResumePayload {
  action: "approve_pr" | "revise" | "finish";
  prTitle?: string;
  prBody?: string;
  feedback?: string;
}

export interface UnifiedAgentConfigurable {
  thread_id?: string;
  model?: string;
  githubToken?: string;
  systemPrompt?: string;
}

export type UnifiedAgentCustomEvent =
  | { type: "mode_selected"; mode: ResolvedMode }
  | { type: "phase"; phase: "planning" | "synthesizing" }
  | { type: "plan_ready"; steps: string[] }
  | { type: "step_start"; index: number; total: number; step: string }
  | {
      type: "step_done";
      index: number;
      total: number;
      step: string;
      result: string;
    }
  | {
      type: "status";
      phase:
        | "creating_sandbox"
        | "cloning"
        | "reusing_sandbox"
        | "coding"
        | "collecting_diff"
        | "awaiting_approval"
        | "publishing"
        | "cleaning_up";
      message: string;
    }
  | {
      type: "sandbox_ready";
      sandboxId: string;
      repoFullName: string;
      baseBranch: string;
      workBranch: string;
    }
  | {
      type: "tool_start";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      step: number;
    }
  | {
      type: "tool_end";
      callId: string;
      name: string;
      output: string;
      durationMs: number;
      isError: boolean;
    }
  | {
      type: "diff_ready";
      changedFiles: ChangedFileEntry[];
      diff: string;
      workBranch: string;
      baseBranch: string;
    }
  | {
      type: "pr_created";
      prUrl: string;
      prNumber: number;
      workBranch: string;
    };

const SolvedStepSchema = z.object({
  step: z.string(),
  result: z.string(),
});

const ChangedFileSchema = z.object({
  status: z.string(),
  path: z.string(),
});

/**
 * 统一 Codex Agent 状态：
 * 同一个 thread_id 下共享完整的 messages 多轮对话上下文，同时支持：
 * - 纯聊天 (chat)
 * - Plan-and-Solve 规划求解 (plan)
 * - 云端沙箱编码 + 工具调用 + Diff 审阅 + 创建 PR (code)
 */
export const UnifiedAgentState = new StateSchema({
  // 共享多轮对话历史（跨 chat / plan / code 无缝衔接）
  messages: MessagesValue,

  // 本轮请求控制
  turnInput: z.string().default(""),
  requestedMode: z.enum(["auto", "chat", "plan", "code"]).default("auto"),
  activeMode: z.enum(["chat", "plan", "code"]).default("chat"),

  // Plan-and-Solve 状态（每次进入 plan 分支时重置）
  planObjective: z.string().default(""),
  plan: z.array(z.string()).default(() => []),
  currentStepIndex: z.number().default(0),
  pastSteps: z.array(SolvedStepSchema).default(() => []),

  // 云端编码工作区状态（同一会话多轮复用同一个沙箱与分支）
  repoUrl: z.string().default(""),
  repoFullName: z.string().default(""),
  baseBranch: z.string().default(""),
  workBranch: z.string().default(""),
  sandboxId: z.string().default(""),
  sandboxRepoUrl: z.string().default(""),
  stepCount: z.number().default(0),
  maxSteps: z.number().default(DEFAULT_MAX_CODE_STEPS),
  changedFiles: z.array(ChangedFileSchema).default(() => []),
  diff: z.string().default(""),
  lastSummary: z.string().default(""),

  // 发布决策状态
  decision: z
    .enum(["pending", "approve_pr", "revise", "finish"])
    .default("pending"),
  prTitle: z.string().default(""),
  prBody: z.string().default(""),
  prUrl: z.string().default(""),
  prNumber: z.number().default(0),
});

const CODE_AGENT_SYSTEM_PROMPT = [
  "你是一个运行在云端隔离沙箱中的资深软件工程 Agent（类 Codex）。",
  "你可以调用工具浏览目录、搜索代码、读取文件、局部编辑文件、新建文件、运行终端命令和查看 git diff。",
  "你与用户处于同一个持续会话中，因此你可以直接参考前面聊天或计划阶段已经讨论过的方案。",
  "",
  "工作原则：",
  "1. 先探索再修改：先用 list_files / search_code / read_file 了解项目结构与相关源码，不要盲目猜测代码内容。",
  "2. 精准最小改动：优先使用 edit_file 局部修改，保持原有代码风格与命名规范，不要做无关改动。",
  "3. 自我验证：修改完成后，如项目存在 typecheck / lint / test 等检查脚本且环境具备依赖，尽量运行验证；如失败请根据报错修复。",
  "4. 不要在工具中执行 `git push` 或修改远程分支——推送分支和创建 PR 会由后续人工审阅节点安全完成。",
  "5. 全部完成并确认 git_diff 无误后，停止调用工具，直接用清晰的中文 Markdown 总结你的修改内容、验证结果与注意事项。",
].join("\n");

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (
        block &&
        typeof block === "object" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        return block.text;
      }
      return "";
    })
    .join("");
}

function getThreadId(config?: LangGraphRunnableConfig): string {
  const tid = (config?.configurable as UnifiedAgentConfigurable | undefined)
    ?.thread_id;
  if (!tid) {
    throw new Error("UnifiedAgent 运行缺少 configurable.thread_id");
  }
  return tid;
}

/**
 * 过滤出适合纯对话/规划模型阅读的干净对话历史（去除底层 ToolMessage 和带未闭合 tool_calls 的中间消息），
 * 确保在同一 thread_id 中从 code 模式切回 chat/plan 模式时不会触发 OpenAI/DeepSeek 消息格式校验错误。
 */
function buildConversationalHistory(messages: BaseMessage[]): BaseMessage[] {
  const cleaned: BaseMessage[] = [];
  for (const msg of messages) {
    if (ToolMessage.isInstance(msg)) continue;
    if (AIMessage.isInstance(msg)) {
      const text = extractTextFromContent(msg.content).trim();
      if (!text) continue;
      cleaned.push(new AIMessage(text));
      continue;
    }
    if (HumanMessage.isInstance(msg)) {
      cleaned.push(msg);
    }
  }
  // 保留最近 24 条有效对话防止超长历史撑爆上下文
  return cleaned.slice(-24);
}

export function parsePlanSteps(rawText: string): string[] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const tryExtractFromJson = (candidate: string): string[] | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        "steps" in parsed &&
        Array.isArray((parsed as { steps: unknown }).steps)
      ) {
        return (parsed as { steps: unknown[] }).steps
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
      }
    } catch {
      return null;
    }
    return null;
  };

  let steps = tryExtractFromJson(cleaned);
  if (!steps) {
    const objectMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objectMatch) steps = tryExtractFromJson(objectMatch[0]);
  }
  if (!steps) {
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrayMatch) steps = tryExtractFromJson(arrayMatch[0]);
  }
  if (!steps || steps.length === 0) {
    steps = cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:\d+[\.\)、]|[-*•])\s*/, "").trim())
      .filter(
        (line) =>
          line.length > 0 && !line.startsWith("{") && !line.startsWith("}")
      );
  }

  const normalized = steps.slice(0, 6);
  return normalized.length > 0
    ? normalized
    : ["分析任务目标并制定完整解决方案"];
}

/**
 * 自动模式路由判断（仅在 requestedMode === "auto" 时生效）：
 * - 明确包含规划/拆解/方案路线诉求 -> plan
 * - 已提供仓库地址且包含修改/重构/修复/新增文件/跑测试等编码动手指令 -> code
 * - 其余问答、概念解释、代码讨论 -> chat
 */
export function inferAutoMode(input: string, hasRepoUrl: boolean): ResolvedMode {
  const text = input.trim().toLowerCase();

  const planPattern =
    /(制定.*计划|规划.*方案|分步.*规划|plan\s+and\s+solve|拆解.*步骤|roadmap|学习计划|实施方案)/i;
  if (planPattern.test(text)) {
    return "plan";
  }

  if (hasRepoUrl) {
    const codePattern =
      /(修改|改动|改一下|重构|修复|修\s*bug|fix\s+|新增.*文件|新建.*文件|帮我写到|提交.*pr|创建.*pr|更新.*readme|补充.*readme|运行.*(test|typecheck|build|lint)|检查.*仓库|在仓库中|落地.*代码|implement|refactor|edit\s+|write\s+.*file)/i;
    if (codePattern.test(text)) {
      return "code";
    }
  }

  return "chat";
}

// ============================================================
// 1. 统一路由入口节点
// ============================================================
async function routerNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const input = state.turnInput.trim();
  const resolvedMode: ResolvedMode =
    state.requestedMode === "auto"
      ? inferAutoMode(input, Boolean(state.repoUrl.trim()))
      : state.requestedMode;

  config?.writer?.({
    type: "mode_selected",
    mode: resolvedMode,
  } satisfies UnifiedAgentCustomEvent);

  const baseUpdate: Partial<typeof UnifiedAgentState.Update> = {
    activeMode: resolvedMode,
    ...(input ? { messages: [new HumanMessage(input)] } : {}),
  };

  if (resolvedMode === "plan") {
    return {
      ...baseUpdate,
      planObjective: input,
      plan: [],
      currentStepIndex: 0,
      pastSteps: [],
    };
  }

  if (resolvedMode === "code") {
    return {
      ...baseUpdate,
      stepCount: 0,
      maxSteps: DEFAULT_MAX_CODE_STEPS,
      decision: "pending" as const,
    };
  }

  return baseUpdate;
}

function routeFromRouter(state: typeof UnifiedAgentState.State): string {
  if (state.activeMode === "plan") return "planner";
  if (state.activeMode === "code") return "ensure_workspace";
  return "chat";
}

// ============================================================
// 2. 纯 SSE 对话节点（共享同一 thread_id 多轮上下文）
// ============================================================
async function chatNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));
  const systemPrompt =
    configurable.systemPrompt?.trim() || DEFAULT_CHAT_SYSTEM_PROMPT;

  const repoContext = state.repoFullName
    ? `\n当前工作台关联的 GitHub 仓库：${state.repoFullName}（分支：${state.workBranch || state.baseBranch || "默认分支"}）。`
    : state.repoUrl
      ? `\n当前工作台选中的 GitHub 仓库：${state.repoUrl}。`
      : "";

  const history = buildConversationalHistory(state.messages);
  const response = await model.invoke(
    [new SystemMessage(systemPrompt + repoContext), ...history],
    config
  );

  return {
    messages: [response],
  };
}

// ============================================================
// 3. Plan-and-Solve 子流节点（planner -> solver loop -> synthesizer）
// ============================================================
async function plannerNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  config?.writer?.({
    type: "phase",
    phase: "planning",
  } satisfies UnifiedAgentCustomEvent);

  const recentContext = buildConversationalHistory(state.messages.slice(0, -1))
    .slice(-4)
    .map((m) => `${HumanMessage.isInstance(m) ? "用户" : "助手"}：${extractTextFromContent(m.content).slice(0, 300)}`)
    .join("\n");

  const response = await model.invoke(
    [
      new SystemMessage(
        [
          "你是一个严谨的 Plan-and-Solve 任务规划专家。",
          "请将用户的目标拆解为 3 到 5 个清晰、有序、可独立执行的子步骤。",
          "要求：",
          '1. 仅输出合法 JSON，格式严格为：{"steps": ["步骤1", "步骤2", ...]}',
          "2. 不要输出任何额外解释或 Markdown 代码块标记。",
          "3. 每个步骤用简洁的一句话描述具体要产出的内容。",
        ].join("\n")
      ),
      new HumanMessage(
        [
          recentContext ? `近期对话背景：\n${recentContext}\n` : "",
          state.repoUrl ? `关联仓库：${state.repoUrl}\n` : "",
          `用户目标：${state.planObjective}`,
        ]
          .filter(Boolean)
          .join("\n")
      ),
    ],
    config
  );

  const rawText = extractTextFromContent(response.content);
  const steps = parsePlanSteps(rawText);

  config?.writer?.({
    type: "plan_ready",
    steps,
  } satisfies UnifiedAgentCustomEvent);

  return {
    plan: steps,
    currentStepIndex: 0,
    pastSteps: [],
  };
}

async function solverNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  const index = state.currentStepIndex;
  const total = state.plan.length;
  const currentStep = state.plan[index] ?? "";

  config?.writer?.({
    type: "step_start",
    index,
    total,
    step: currentStep,
  } satisfies UnifiedAgentCustomEvent);

  const planOverview = state.plan.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const previousContext =
    state.pastSteps.length > 0
      ? state.pastSteps
          .map(
            (item, i) =>
              `### 已完成步骤 ${i + 1}：${item.step}\n${item.result}`
          )
          .join("\n\n")
      : "（暂无，这是第一步）";

  const response = await model.invoke(
    [
      new SystemMessage(
        [
          "你是一个高效、务实的 Plan-and-Solve 执行专家。",
          "请专注于完成「当前步骤」，并充分衔接前面已完成步骤的结论。",
          "输出要求：重点突出、条理清晰、精炼实用（控制在 200~400 字左右），不要重复整体计划列表。",
        ].join("\n")
      ),
      new HumanMessage(
        [
          `总目标：${state.planObjective}`,
          "",
          `完整计划：\n${planOverview}`,
          "",
          `已完成步骤结果：\n${previousContext}`,
          "",
          `现在请执行第 ${index + 1}/${total} 步：${currentStep}`,
        ].join("\n")
      ),
    ],
    config
  );

  const result = extractTextFromContent(response.content).trim();

  config?.writer?.({
    type: "step_done",
    index,
    total,
    step: currentStep,
    result,
  } satisfies UnifiedAgentCustomEvent);

  return {
    pastSteps: [...state.pastSteps, { step: currentStep, result }],
    currentStepIndex: index + 1,
  };
}

function shouldContinueSolving(state: typeof UnifiedAgentState.State): string {
  if (state.currentStepIndex < state.plan.length) {
    return "solver";
  }
  return "synthesizer";
}

async function synthesizerNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  config?.writer?.({
    type: "phase",
    phase: "synthesizing",
  } satisfies UnifiedAgentCustomEvent);

  const stepsSummary = state.pastSteps
    .map((item, i) => `### 步骤 ${i + 1}：${item.step}\n${item.result}`)
    .join("\n\n");

  const response = await model.invoke(
    [
      new SystemMessage(
        [
          "你是一个总结与交付专家。",
          "请根据用户原始目标以及各个步骤的执行成果，整合成一份完整、清晰、可直接落地的最终答复。",
          "注意保持结构清晰，提炼关键结论与可执行建议。",
        ].join("\n")
      ),
      new HumanMessage(
        [
          `用户原始目标：${state.planObjective}`,
          "",
          `各步骤执行结果：\n${stepsSummary}`,
          "",
          "请生成最终综合方案：",
        ].join("\n")
      ),
    ],
    config
  );

  const finalResponse = extractTextFromContent(response.content).trim();

  // 将最终综合方案写回共享 messages，这样用户下一轮切到云端编码时可直接引用该方案！
  return {
    messages: [new AIMessage(finalResponse)],
    lastSummary: finalResponse,
  };
}

// ============================================================
// 4. 云端编码子流节点（ensure_workspace -> code_agent <-> code_tools -> collect_diff -> publish_approval -> publish_pr | code_agent | cleanup）
// ============================================================
async function ensureWorkspaceNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = resolveGitHubToken(configurable.githubToken);

  if (getSandboxProvider().name === "e2b") {
    getE2BApiKey();
  }

  // 若同一会话已有存活且同一仓库的沙箱，直接复用，避免重复克隆
  if (state.sandboxId && state.sandboxRepoUrl === repo.cloneUrl) {
    try {
      const existing = await getOrConnectSandboxSession(
        threadId,
        state.sandboxId
      );
      const probe = await existing.exec("pwd", { timeoutMs: 8_000 });
      if (probe.exitCode === 0) {
        config?.writer?.({
          type: "status",
          phase: "reusing_sandbox",
          message: `复用现有云端沙箱 ${existing.id}（${repo.fullName} · ${state.workBranch}）...`,
        } satisfies UnifiedAgentCustomEvent);

        config?.writer?.({
          type: "sandbox_ready",
          sandboxId: existing.id,
          repoFullName: repo.fullName,
          baseBranch: state.baseBranch || "main",
          workBranch: state.workBranch,
        } satisfies UnifiedAgentCustomEvent);

        return {
          repoFullName: repo.fullName,
        };
      }
    } catch {
      // 旧沙箱已过期或已销毁，下面重新创建
    }
  }

  config?.writer?.({
    type: "status",
    phase: "creating_sandbox",
    message: "正在分配云端 Firecracker 沙箱环境...",
  } satisfies UnifiedAgentCustomEvent);

  const session = await createSandboxSession(threadId);
  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch = `codex/${shortId}`;

  config?.writer?.({
    type: "status",
    phase: "cloning",
    message: `正在克隆仓库 ${repo.fullName} 并创建分支 ${workBranch}...`,
  } satisfies UnifiedAgentCustomEvent);

  const { resolvedBaseBranch } = await cloneRepoInSandbox({
    session,
    repo,
    baseBranch: state.baseBranch || undefined,
    workBranch,
    token,
  });

  config?.writer?.({
    type: "sandbox_ready",
    sandboxId: session.id,
    repoFullName: repo.fullName,
    baseBranch: resolvedBaseBranch,
    workBranch,
  } satisfies UnifiedAgentCustomEvent);

  const initialFiles = await session.listFiles(".", 2);
  const treePreview =
    initialFiles.length > 0
      ? initialFiles.slice(0, 80).join("\n")
      : "（仓库为空）";

  const workspaceNote = new HumanMessage(
    [
      `[云端沙箱已就绪] 仓库：${repo.fullName}（基准分支：${resolvedBaseBranch}，当前工作分支：${workBranch}）`,
      `顶层文件概览：\n${treePreview}`,
      "请结合上方对话历史与用户最新要求，开始调用工具探索并修改代码。",
    ].join("\n\n")
  );

  return {
    repoFullName: repo.fullName,
    baseBranch: resolvedBaseBranch,
    workBranch,
    sandboxId: session.id,
    sandboxRepoUrl: repo.cloneUrl,
    messages: [workspaceNote],
  };
}

async function codeAgentNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const session = await getOrConnectSandboxSession(threadId, state.sandboxId);

  config?.writer?.({
    type: "status",
    phase: "coding",
    message:
      state.stepCount === 0
        ? "Agent 正在分析代码库并规划改动..."
        : `Agent 正在思考下一步（已执行 ${state.stepCount}/${state.maxSteps} 步工具调用）...`,
  } satisfies UnifiedAgentCustomEvent);

  const tools = createSandboxTools(session);
  const resolvedModel = resolveDeepSeekModel(configurable.model);
  const llm = createDeepSeekModel(resolvedModel).bindTools(tools);

  const inputMessages: BaseMessage[] = [
    new SystemMessage(CODE_AGENT_SYSTEM_PROMPT),
    ...state.messages,
  ];

  const response = await llm.invoke(inputMessages, config);
  const responseText = extractTextFromContent(response.content).trim();

  return {
    messages: [response],
    ...(responseText ? { lastSummary: responseText } : {}),
  };
}

function shouldRunCodeTools(state: typeof UnifiedAgentState.State): string {
  const lastMessage = state.messages[state.messages.length - 1];
  if (
    lastMessage &&
    AIMessage.isInstance(lastMessage) &&
    Array.isArray(lastMessage.tool_calls) &&
    lastMessage.tool_calls.length > 0 &&
    state.stepCount < state.maxSteps
  ) {
    return "code_tools";
  }
  return "collect_diff";
}

async function codeToolsNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const session = await getOrConnectSandboxSession(threadId, state.sandboxId);
  const tools = createSandboxTools(session);
  const toolMap = new Map<string, StructuredToolInterface>(
    tools.map((t) => [t.name, t])
  );

  const lastMessage = state.messages[state.messages.length - 1];
  const toolCalls =
    lastMessage && AIMessage.isInstance(lastMessage)
      ? (lastMessage.tool_calls ?? [])
      : [];

  const toolMessages: ToolMessage[] = [];
  let nextStepCount = state.stepCount;

  for (const call of toolCalls) {
    nextStepCount += 1;
    const callId = call.id ?? crypto.randomUUID();
    const args = (call.args ?? {}) as Record<string, unknown>;

    config?.writer?.({
      type: "tool_start",
      callId,
      name: call.name,
      args,
      step: nextStepCount,
    } satisfies UnifiedAgentCustomEvent);

    const startedAt = Date.now();
    const matchedTool = toolMap.get(call.name);
    let output = "";
    let isError = false;

    if (!matchedTool) {
      output = `未知工具：${call.name}`;
      isError = true;
    } else {
      try {
        const rawResult = await matchedTool.invoke(args, config);
        output =
          typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
      } catch (err) {
        output = `工具 ${call.name} 执行异常：${err instanceof Error ? err.message : String(err)}`;
        isError = true;
      }
    }

    const durationMs = Date.now() - startedAt;
    const safeOutput = truncateOutput(output);

    config?.writer?.({
      type: "tool_end",
      callId,
      name: call.name,
      output: safeOutput,
      durationMs,
      isError,
    } satisfies UnifiedAgentCustomEvent);

    toolMessages.push(
      new ToolMessage({
        tool_call_id: callId,
        name: call.name,
        content: safeOutput,
      })
    );
  }

  return {
    messages: toolMessages,
    stepCount: nextStepCount,
  };
}

async function collectDiffNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const session = await getOrConnectSandboxSession(threadId, state.sandboxId);

  config?.writer?.({
    type: "status",
    phase: "collecting_diff",
    message: "正在生成 Git Diff 与变更文件清单...",
  } satisfies UnifiedAgentCustomEvent);

  const changedFiles = await session.getChangedFiles();
  const diff = await session.getGitDiff();

  config?.writer?.({
    type: "diff_ready",
    changedFiles,
    diff,
    workBranch: state.workBranch,
    baseBranch: state.baseBranch,
  } satisfies UnifiedAgentCustomEvent);

  return {
    changedFiles,
    diff,
  };
}

function publishApprovalNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const hasGithubToken = Boolean(resolveGitHubToken(configurable.githubToken));

  config?.writer?.({
    type: "status",
    phase: "awaiting_approval",
    message: "代码改动已就绪，请在右侧审阅 Diff 后选择创建 PR、继续修改或结束",
  } satisfies UnifiedAgentCustomEvent);

  const resumeValue = interrupt<PublishInterruptPayload, PublishResumePayload>({
    repoFullName: state.repoFullName,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
    changedFiles: state.changedFiles,
    diff: state.diff,
    summary: state.lastSummary,
    hasGithubToken,
  });

  if (resumeValue.action === "revise") {
    const feedback = resumeValue.feedback?.trim() || "请检查当前改动并优化。";
    return {
      decision: "revise" as const,
      maxSteps: state.stepCount + 8,
      messages: [
        new HumanMessage(
          `用户审阅了当前 Diff 并提出以下修改意见，请在现有工作区继续修改并验证：\n${feedback}`
        ),
      ],
    };
  }

  if (resumeValue.action === "approve_pr") {
    const defaultTitle = `[CloudForge] ${(state.turnInput || "Update").slice(0, 60)}`;
    const defaultBody = [
      "## Summary",
      state.lastSummary || state.turnInput,
      "",
      "## Changed Files",
      ...state.changedFiles.map((f) => `- \`${f.status}\` \`${f.path}\``),
      "",
      "---",
      "_Generated by CloudForge · Cloud Coding Agent_",
    ].join("\n");

    return {
      decision: "approve_pr" as const,
      prTitle: resumeValue.prTitle?.trim() || defaultTitle,
      prBody: resumeValue.prBody?.trim() || defaultBody,
    };
  }

  return {
    decision: "finish" as const,
  };
}

function routeAfterApproval(state: typeof UnifiedAgentState.State): string {
  if (state.decision === "approve_pr") return "publish_pr";
  if (state.decision === "revise") return "code_agent";
  return "cleanup";
}

async function publishPrNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);
  const configurable = (config?.configurable ?? {}) as UnifiedAgentConfigurable;
  const session = await getOrConnectSandboxSession(threadId, state.sandboxId);
  const repo = parseGitHubRepoUrl(state.repoUrl);
  const token = resolveGitHubToken(configurable.githubToken);

  config?.writer?.({
    type: "status",
    phase: "publishing",
    message: `正在推送分支 ${state.workBranch} 并创建 GitHub PR...`,
  } satisfies UnifiedAgentCustomEvent);

  const { prUrl, prNumber } = await pushBranchAndCreatePr({
    session,
    repo,
    baseBranch: state.baseBranch,
    workBranch: state.workBranch,
    commitMessage: state.prTitle || `feat: ${state.turnInput.slice(0, 60)}`,
    prTitle: state.prTitle || `[CloudForge] ${state.turnInput.slice(0, 60)}`,
    prBody: state.prBody || state.lastSummary,
    token,
  });

  config?.writer?.({
    type: "pr_created",
    prUrl,
    prNumber,
    workBranch: state.workBranch,
  } satisfies UnifiedAgentCustomEvent);

  return {
    prUrl,
    prNumber,
    messages: [
      new AIMessage(
        `已成功推送分支 \`${state.workBranch}\` 并创建 Pull Request #${prNumber}：${prUrl}`
      ),
    ],
  };
}

async function cleanupNode(
  state: typeof UnifiedAgentState.State,
  config?: LangGraphRunnableConfig
) {
  const threadId = getThreadId(config);

  config?.writer?.({
    type: "status",
    phase: "cleaning_up",
    message: "正在释放云端沙箱资源...",
  } satisfies UnifiedAgentCustomEvent);

  await destroySandboxSession(threadId, state.sandboxId);
  return {
    sandboxId: "",
    sandboxRepoUrl: "",
  };
}

const unifiedWorkflow = new StateGraph(UnifiedAgentState)
  .addNode("router", routerNode)
  .addNode("chat", chatNode)
  .addNode("planner", plannerNode)
  .addNode("solver", solverNode)
  .addNode("synthesizer", synthesizerNode)
  .addNode("ensure_workspace", ensureWorkspaceNode)
  .addNode("code_agent", codeAgentNode)
  .addNode("code_tools", codeToolsNode)
  .addNode("collect_diff", collectDiffNode)
  .addNode("publish_approval", publishApprovalNode)
  .addNode("publish_pr", publishPrNode)
  .addNode("cleanup", cleanupNode)
  .addEdge(START, "router")
  .addConditionalEdges("router", routeFromRouter, {
    chat: "chat",
    planner: "planner",
    ensure_workspace: "ensure_workspace",
  })
  .addEdge("chat", END)
  .addEdge("planner", "solver")
  .addConditionalEdges("solver", shouldContinueSolving, {
    solver: "solver",
    synthesizer: "synthesizer",
  })
  .addEdge("synthesizer", END)
  .addEdge("ensure_workspace", "code_agent")
  .addConditionalEdges("code_agent", shouldRunCodeTools, {
    code_tools: "code_tools",
    collect_diff: "collect_diff",
  })
  .addEdge("code_tools", "code_agent")
  .addEdge("collect_diff", "publish_approval")
  .addConditionalEdges("publish_approval", routeAfterApproval, {
    publish_pr: "publish_pr",
    code_agent: "code_agent",
    cleanup: "cleanup",
  })
  .addEdge("publish_pr", "cleanup")
  .addEdge("cleanup", END);

export async function getUnifiedAgentGraph() {
  const checkpointer = await getLangGraphCheckpointer();
  return unifiedWorkflow.compile({ checkpointer });
}
