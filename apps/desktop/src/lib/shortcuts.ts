import React from "react";
import { t } from "./i18n";
import type { SendShortcut } from "./prefs";

/**
 * 全局快捷键注册表（设置页「键盘快捷键」的数据源）：
 * - 命令表 + 默认绑定集中在这里，组件不再各自 window.addEventListener；
 * - 用户重绑定落 localStorage（myagent.desktop.shortcuts），只存与默认不同的项；
 * - 冲突检测按 scope 比较（同 scope 内不允许两个命令占用同一组键）；
 * - 绑定写法：Mod+Shift+P（Mod = macOS ⌘ / 其他平台 Ctrl），键名用 KeyboardEvent.key。
 */

export type ShortcutScope = "global" | "editor" | "workspace";

export interface ShortcutCommand {
  id: string;
  /** 展示名（i18n key） */
  titleKey: string;
  scope: ShortcutScope;
  defaultKeys: string;
  /** false = 只读展示（例如由 Monaco 接管的保存） */
  rebindable: boolean;
}

export const SHORTCUT_COMMANDS: ShortcutCommand[] = [
  { id: "app.settings", titleKey: "shortcuts.app.settings", scope: "global", defaultKeys: "Mod+,", rebindable: true },
  { id: "app.newTask", titleKey: "shortcuts.app.newTask", scope: "global", defaultKeys: "Mod+N", rebindable: true },
  { id: "app.togglePet", titleKey: "shortcuts.app.togglePet", scope: "global", defaultKeys: "Mod+Shift+P", rebindable: true },
  { id: "editor.quickOpen", titleKey: "shortcuts.editor.quickOpen", scope: "editor", defaultKeys: "Mod+P", rebindable: true },
  { id: "editor.aiRewrite", titleKey: "shortcuts.editor.aiRewrite", scope: "editor", defaultKeys: "Mod+K", rebindable: true },
  { id: "editor.toggleTree", titleKey: "shortcuts.editor.toggleTree", scope: "editor", defaultKeys: "Mod+B", rebindable: true },
  { id: "editor.save", titleKey: "shortcuts.editor.save", scope: "editor", defaultKeys: "Mod+S", rebindable: false },
  { id: "workspace.newTerminal", titleKey: "shortcuts.workspace.newTerminal", scope: "workspace", defaultKeys: "Mod+T", rebindable: true }
];

const STORAGE_KEY = "myagent.desktop.shortcuts";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

let bindings: Record<string, string> | null = null;
const listeners = new Set<() => void>();

function load(): Record<string, string> {
  if (bindings) return bindings;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    bindings = raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    bindings = {};
  }
  return bindings;
}

function persist(next: Record<string, string>) {
  bindings = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式下不可写：快捷键重绑定只是偏好，忽略 */
  }
  for (const listener of listeners) listener();
}

export function subscribeShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 当前生效的绑定（用户覆盖优先） */
export function bindingOf(id: string): string {
  const override = load()[id];
  if (typeof override === "string") return override;
  return SHORTCUT_COMMANDS.find((c) => c.id === id)?.defaultKeys ?? "";
}

export function overrides(): Record<string, string> {
  return { ...load() };
}

/** 设为 null 表示恢复默认 */
export function setBinding(id: string, keys: string | null) {
  const next = { ...load() };
  if (keys === null || sameShortcut(keys, SHORTCUT_COMMANDS.find((c) => c.id === id)?.defaultKeys ?? "")) delete next[id];
  else next[id] = keys;
  persist(next);
}

export function resetBindings() {
  persist({});
}

/** 全局命令也会与编辑器或工作区中的快捷键争用。 */
export function findConflicts(id: string, keys: string): ShortcutCommand[] {
  const scope = SHORTCUT_COMMANDS.find((c) => c.id === id)?.scope;
  if (!keys) return [];
  return SHORTCUT_COMMANDS.filter((c) =>
    c.id !== id && (c.scope === scope || c.scope === "global" || scope === "global") && sameShortcut(bindingOf(c.id), keys)
  );
}

export function sameShortcut(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl";

/** 展示用文案：Mod+Shift+P → ⌘⇧P（macOS）/ Ctrl+Shift+P */
export function formatKeys(keys: string): string {
  if (!keys) return t("shortcuts.unbound");
  const parts = keys.split("+");
  const out = parts.map((part) => {
    if (part === "Mod") return MOD_LABEL;
    if (part === "Shift") return IS_MAC ? "⇧" : "Shift";
    if (part === "Alt") return IS_MAC ? "⌥" : "Alt";
    if (part === "Control") return IS_MAC ? "⌃" : "Ctrl";
    if (part === "Plus") return "+";
    if (part.length === 1) return part.toUpperCase();
    return part;
  });
  return IS_MAC ? out.join("") : out.join("+");
}

/** 把键盘事件规范成绑定写法；无法识别时返回 null */
export function eventToKeys(e: KeyboardEvent): string | null {
  const key = e.key;
  if (e.isComposing || !key || ["Meta", "Control", "Shift", "Alt", "OS", "Dead", "Process", "Unidentified"].includes(key)) return null;
  const parts: string[] = [];
  if (IS_MAC ? e.metaKey : e.ctrlKey) parts.push("Mod");
  if (IS_MAC && e.ctrlKey) parts.push("Control");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  const name = key === " " ? "Space" : key === "+" ? "Plus" : key.length === 1 ? key.toLowerCase() : key;
  parts.push(name);
  return parts.join("+");
}

export function matchesBinding(e: KeyboardEvent, keys: string): boolean {
  if (!keys) return false;
  const normalized = eventToKeys(e);
  if (!normalized) return false;
  return sameShortcut(normalized, keys);
}

export function shouldSendPrompt(event: KeyboardEvent, setting: SendShortcut, text: string): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return false;
  const modified = event.metaKey || event.ctrlKey;
  if (setting === "modEnter") return modified;
  return setting !== "modEnterMultiline" || modified || !text.includes("\n");
}

export type ShortcutHandlers = Record<string, (e: KeyboardEvent) => boolean | void>;

/**
 * 注册一组命令处理器：单个 window keydown（捕获阶段）统一分发。
 * 处理器返回 true 表示已消费（自动 preventDefault + stopPropagation）；返回 false / undefined 表示放行。
 * handlers 用 ref 持有最新值：回调里读到的状态永远是当前渲染的，不需要把依赖列进 effect。
 */
export function useShortcuts(handlers: ShortcutHandlers, enabled = true) {
  const ref = React.useRef(handlers);
  ref.current = handlers;

  React.useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("[data-shortcut-recorder]")) return;
      if (!(e.metaKey || e.ctrlKey || e.altKey) && target?.closest("input, textarea, [contenteditable='true']")) return;
      for (const id of Object.keys(ref.current)) {
        if (!matchesBinding(e, bindingOf(id))) continue;
        const handled = ref.current[id](e);
        if (handled !== false) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled]);
}
