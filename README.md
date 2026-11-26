# learn-langgraph

A TypeScript learning project for **LangGraph** powered by **Next.js** and **Bun**, featuring:
- **DeepSeek API + SSE** streaming multi-turn chatbot
- **Slash Commands (`/`)** inside the chat input:
  - `/approval` (or `/审批`) — runs the LangGraph **Human-in-the-Loop (Interrupt & Resume)** graph
  - `/plan` (or `/计划`) — runs the LangGraph **Plan-and-Solve Agent** (`planner -> solver (loop) -> synthesizer`) with real-time SSE streaming

## Setup

```bash
bun install
```

Copy `.env.example` to `.env.local` and fill in your DeepSeek API Key:

```bash
cp .env.example .env.local
```

```env
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-chat
```

## Run

```bash
bun run dev
```

Open [http://localhost:3000](http://localhost:3000) to chat with the DeepSeek SSE bot and type `/` to invoke `/approval` or `/plan`.

The standalone Interrupt & Resume demo page is also available at [http://localhost:3000/approval](http://localhost:3000/approval).

## Scripts

- `bun run dev` — Start Next.js dev server on port 3000
- `bun run build` — Production build
- `bun run start` — Start production server
- `bun run typecheck` — Run TypeScript type checking (`tsc --noEmit`)
- `bun run demo:basic` — Run the starter graph in `index.ts`
