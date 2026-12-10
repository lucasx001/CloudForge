"use client";

import React, { createContext, useContext, useRef } from "react";
import { useStore } from "zustand";
import {
  type WorkbenchStoreApi,
  createWorkbenchStore,
} from "@/stores/workbench-store";
import type {
  AuthMeResponse,
  SessionItem,
  WorkbenchStore,
} from "@/stores/types";

const WorkbenchStoreContext = createContext<WorkbenchStoreApi | null>(null);

export interface WorkbenchStoreProviderProps {
  initialAuthState?: AuthMeResponse | null;
  initialSessions?: SessionItem[];
  children: React.ReactNode;
}

/**
 * Next.js App Router SSR 安全的 Zustand Provider：
 * - 每个请求/客户端树独立创建 Store 实例，避免跨请求全局单例污染；
 * - 接收服务端 layout.tsx 预取的 authState / sessions，首屏 SSR 直接输出真实侧边栏与登录态，零闪烁。
 */
export function WorkbenchStoreProvider({
  initialAuthState,
  initialSessions,
  children,
}: WorkbenchStoreProviderProps) {
  const storeRef = useRef<WorkbenchStoreApi | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createWorkbenchStore({
      ...(initialAuthState !== undefined
        ? { authState: initialAuthState, authLoaded: true }
        : {}),
      ...(initialSessions !== undefined ? { sessions: initialSessions } : {}),
    });
  }

  return (
    <WorkbenchStoreContext.Provider value={storeRef.current}>
      {children}
    </WorkbenchStoreContext.Provider>
  );
}

export function useWorkbenchStoreApi(): WorkbenchStoreApi {
  const store = useContext(WorkbenchStoreContext);
  if (!store) {
    throw new Error(
      "useWorkbenchStoreApi 必须在 WorkbenchStoreProvider 内部使用"
    );
  }
  return store;
}

export function useWorkbenchStore<T>(
  selector: (store: WorkbenchStore) => T
): T {
  const store = useWorkbenchStoreApi();
  return useStore(store, selector);
}
