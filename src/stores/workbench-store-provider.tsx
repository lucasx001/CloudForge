"use client";

import React, { createContext, useContext, useRef } from "react";
import { useStore } from "zustand";
import {
  type WorkbenchStoreApi,
  createWorkbenchStore,
} from "@/stores/workbench-store";
import type { WorkbenchStore } from "@/stores/types";

const WorkbenchStoreContext = createContext<WorkbenchStoreApi | null>(null);

export interface WorkbenchStoreProviderProps {
  children: React.ReactNode;
}

/**
 * Next.js App Router SSR 安全的 Zustand Provider：
 * 每个客户端挂载树独立创建 Store 实例，避免跨请求全局单例污染。
 */
export function WorkbenchStoreProvider({
  children,
}: WorkbenchStoreProviderProps) {
  const storeRef = useRef<WorkbenchStoreApi | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createWorkbenchStore();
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
