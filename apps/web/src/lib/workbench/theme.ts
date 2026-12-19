export const THEME_STORAGE_KEY = "cloudforge.theme" as const;

export type ThemeMode = "light" | "dark";

/**
 * 注入 <head> 的极简同步主题初始化脚本：
 * 在首帧绘制与 React hydration 前从 localStorage 恢复用户上次选择的主题，彻底避免闪烁（FOUC）。
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=window.localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});var r=document.documentElement;if(t==="dark"){r.classList.add("dark");r.style.colorScheme="dark";}else if(t==="light"){r.classList.remove("dark");r.style.colorScheme="light";}}catch(e){}})();`;

export function readStoredTheme(): ThemeMode | null {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark" || raw === "light") {
      return raw;
    }
  } catch {
    // 忽略隐私模式或禁用 storage 异常
  }
  return null;
}

export function applyThemeMode(
  theme: ThemeMode,
  options?: { persist?: boolean }
): void {
  const root = document.documentElement;
  const isDark = theme === "dark";
  root.classList.toggle("dark", isDark);
  root.style.colorScheme = theme;

  if (options?.persist !== false) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 忽略隐私模式或配额异常
    }
  }
}
