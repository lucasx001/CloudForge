import { z } from "zod";
import { END, ReducedValue, START, StateGraph, StateSchema } from "@langchain/langgraph";

const GraphState = new StateSchema({
  input: z.string(),
  steps: new ReducedValue(
    z.array(z.string()).default(() => []),
    {
      inputSchema: z.string(),
      reducer: (prev, next) => [...prev, next],
    }
  ),
  output: z.string().default(""),
});

function greetNode(state: typeof GraphState.State) {
  return {
    steps: "greetNode",
    output: `Hello, ${state.input}!`,
  };
}

function finalizeNode(state: typeof GraphState.State) {
  return {
    steps: "finalizeNode",
    output: `${state.output} Welcome to LangGraph TypeScript + Bun.`,
  };
}

const graph = new StateGraph(GraphState)
  .addNode("greet", greetNode)
  .addNode("finalize", finalizeNode)
  .addEdge(START, "greet")
  .addEdge("greet", "finalize")
  .addEdge("finalize", END)
  .compile();

async function main() {
  const result = await graph.invoke({ input: "LangGraph Learner" });
  console.log("Graph result:", result);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
