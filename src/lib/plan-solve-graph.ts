import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import {
  END,
  LangGraphRunnableConfig,
  MemorySaver,
  ReducedValue,
  START,
  StateGraph,
  StateSchema,
} from "@langchain/langgraph";
import { z } from "zod";
import {
  createDeepSeekModel,
  type DeepSeekModel,
  resolveDeepSeekModel,
} from "@/lib/chat-graph";

export interface SolvedStep {
  step: string;
  result: string;
}

export type PlanSolveCustomEvent =
  | { type: "phase"; phase: "planning" | "synthesizing" }
  | { type: "plan_ready"; steps: string[] }
  | { type: "step_start"; index: number; total: number; step: string }
  | { type: "step_done"; index: number; total: number; step: string; result: string };

export interface PlanSolveConfigurable {
  thread_id?: string;
  model?: DeepSeekModel;
}

const SolvedStepSchema = z.object({
  step: z.string(),
  result: z.string(),
});

export const PlanSolveState = new StateSchema({
  objective: z.string(),
  plan: z.array(z.string()).default(() => []),
  currentStepIndex: z.number().default(0),
  pastSteps: new ReducedValue(
    z.array(SolvedStepSchema).default(() => []),
    {
      inputSchema: z.array(SolvedStepSchema),
      reducer: (prev, next) => [...prev, ...next],
    }
  ),
  finalResponse: z.string().default(""),
});

function extractTextFromMessageContent(content: unknown): string {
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
    if (objectMatch) {
      steps = tryExtractFromJson(objectMatch[0]);
    }
  }

  if (!steps) {
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrayMatch) {
      steps = tryExtractFromJson(arrayMatch[0]);
    }
  }

  if (!steps || steps.length === 0) {
    steps = cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:\d+[\.\)、]|[-*•])\s*/, "").trim())
      .filter((line) => line.length > 0 && !line.startsWith("{") && !line.startsWith("}"));
  }

  const normalized = steps.slice(0, 6);
  return normalized.length > 0
    ? normalized
    : ["分析任务目标并制定完整解决方案"];
}

async function plannerNode(
  state: typeof PlanSolveState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as PlanSolveConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  config?.writer?.({
    type: "phase",
    phase: "planning",
  } satisfies PlanSolveCustomEvent);

  const response = await model.invoke(
    [
      new SystemMessage(
        [
          "你是一个严谨的 Plan-and-Solve 任务规划专家。",
          "请将用户的目标拆解为 3 到 5 个清晰、有序、可独立执行的子步骤。",
          "要求：",
          "1. 仅输出合法 JSON，格式严格为：{\"steps\": [\"步骤1\", \"步骤2\", ...]}",
          "2. 不要输出任何额外解释或 Markdown 代码块标记。",
          "3. 每个步骤用简洁的一句话描述具体要产出的内容。",
        ].join("\n")
      ),
      new HumanMessage(`用户目标：${state.objective}`),
    ],
    config
  );

  const rawText = extractTextFromMessageContent(response.content);
  const steps = parsePlanSteps(rawText);

  config?.writer?.({
    type: "plan_ready",
    steps,
  } satisfies PlanSolveCustomEvent);

  return {
    plan: steps,
    currentStepIndex: 0,
  };
}

async function solverNode(
  state: typeof PlanSolveState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as PlanSolveConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  const index = state.currentStepIndex;
  const total = state.plan.length;
  const currentStep = state.plan[index] ?? "";

  config?.writer?.({
    type: "step_start",
    index,
    total,
    step: currentStep,
  } satisfies PlanSolveCustomEvent);

  const planOverview = state.plan
    .map((s, i) => `${i + 1}. ${s}`)
    .join("\n");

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
          `总目标：${state.objective}`,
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

  const result = extractTextFromMessageContent(response.content).trim();

  config?.writer?.({
    type: "step_done",
    index,
    total,
    step: currentStep,
    result,
  } satisfies PlanSolveCustomEvent);

  return {
    pastSteps: [{ step: currentStep, result }],
    currentStepIndex: index + 1,
  };
}

function shouldContinueSolving(state: typeof PlanSolveState.State) {
  if (state.currentStepIndex < state.plan.length) {
    return "solver";
  }
  return "synthesizer";
}

async function synthesizerNode(
  state: typeof PlanSolveState.State,
  config?: LangGraphRunnableConfig
) {
  const configurable = (config?.configurable ?? {}) as PlanSolveConfigurable;
  const model = createDeepSeekModel(resolveDeepSeekModel(configurable.model));

  config?.writer?.({
    type: "phase",
    phase: "synthesizing",
  } satisfies PlanSolveCustomEvent);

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
          `用户原始目标：${state.objective}`,
          "",
          `各步骤执行结果：\n${stepsSummary}`,
          "",
          "请生成最终综合方案：",
        ].join("\n")
      ),
    ],
    config
  );

  const finalResponse = extractTextFromMessageContent(response.content).trim();

  return {
    finalResponse,
  };
}

// 挂载到 globalThis，避免 Next.js 开发模式下热更新导致 checkpointer 状态丢失
const globalForPlanSolve = globalThis as unknown as {
  __planSolveCheckpointer?: MemorySaver;
};

const checkpointer =
  globalForPlanSolve.__planSolveCheckpointer ?? new MemorySaver();

if (process.env.NODE_ENV !== "production") {
  globalForPlanSolve.__planSolveCheckpointer = checkpointer;
}

export const planSolveGraph = new StateGraph(PlanSolveState)
  .addNode("planner", plannerNode)
  .addNode("solver", solverNode)
  .addNode("synthesizer", synthesizerNode)
  .addEdge(START, "planner")
  .addEdge("planner", "solver")
  .addConditionalEdges("solver", shouldContinueSolving, {
    solver: "solver",
    synthesizer: "synthesizer",
  })
  .addEdge("synthesizer", END)
  .compile({ checkpointer });
