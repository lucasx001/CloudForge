# `@cloudforge/llm`

CloudForge 统一的 LLM Provider 抽象、模型目录、流式协议解析与 DSML 清洗包。

## 子路径导出

- `@cloudforge/llm` — 汇总导出目录、类型、消息工具、注册表与内置 `deepSeekProvider`
- `@cloudforge/llm/catalog` — **纯客户端安全** 模型目录与 Provider 推断工具（零 `@langchain/*`、零 `node:*` 依赖，可安全导入 Next.js Client Components）
- `@cloudforge/llm/types` — `LlmProvider`、`LlmInvokeParams`、`LlmStreamParser`、`StepTokenUsage` 等核心契约
- `@cloudforge/llm/message-utils` — 厂商无关的文本与 Token/缓存用量提取器
- `@cloudforge/llm/registry` — Provider 动态注册、模型路由、密钥聚合与跨 Provider 文本清洗
- `@cloudforge/llm/providers/deepseek` — DeepSeek Provider（包含 `reasoning_content` 回传与 DSML 自动恢复）
- `@cloudforge/llm/providers/deepseek/dsml` — DeepSeek DSML 标记解析、剥离与有状态流式过滤器

## 常用命令

```bash
bun test packages/llm      # 运行单元测试
bun run --cwd packages/llm typecheck
```
