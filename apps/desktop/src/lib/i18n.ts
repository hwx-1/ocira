import { useSyncExternalStore } from "react";
import { zh } from "../locales/zh";
import { en } from "../locales/en";

/**
 * 轻量 i18n 骨架（设置页「一般 → 语言」）：
 * 只覆盖设置页与主框架（侧边导航、通用按钮），其余页面文案后续逐步迁移。
 * 字典是扁平的点分 key；缺 key 时回落到中文，再缺就回落到 key 本身。
 */

export type Language = "zh" | "en";

const DICTS: Record<Language, Record<string, string>> = { zh, en };
const listeners = new Set<() => void>();
let current: Language = "zh";

export function getLanguage(): Language {
  return current;
}

export function setLanguage(lang: Language) {
  if (lang === current) return;
  current = lang;
  if (typeof document !== "undefined") document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  for (const listener of listeners) listener();
}

export function detectLanguage(pref: "system" | "zh" | "en"): Language {
  if (pref !== "system") return pref;
  if (typeof navigator !== "undefined" && /^en/i.test(navigator.language ?? "")) return "en";
  return "zh";
}

/** key 支持 {name} 占位符 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const raw = DICTS[current][key] ?? DICTS.zh[key] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`));
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 订阅语言变化：组件里调用一次即可在切换语言时重渲染（文案仍用 t() 读取） */
export function useI18n(): { t: typeof t; lang: Language } {
  const lang = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  return { t, lang };
}
