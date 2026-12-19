import { streams } from "@trigger.dev/sdk";
import {
  AGENT_UI_STREAM_KEY,
  type CloudForgeUIMessageChunk,
} from "@/lib/chat/types";

/**
 * 前后端共享的 Trigger.dev Realtime Stream 定义：
 * Worker 将 `createUnifiedAgentUiStream()` 产出的 `UIMessageChunk` 直接 pipe 到该流，
 * 浏览器通过 Scoped Public Access Token 直连订阅并支持断线/刷新重连。
 */
export const agentUiStream = streams.define<CloudForgeUIMessageChunk>({
  id: AGENT_UI_STREAM_KEY,
});
