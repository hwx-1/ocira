import React from "react";
import { t } from "./i18n";
import type { SendShortcut } from "./prefs";

/**
 * 全局快捷键注册表（设置页「键盘快捷键」的数据源）：
 * - 命令表 + 默认绑定集中在这里，组件不再各自 window.addEventListener；
 * - 用户重绑定落 localStorage（myagent.desktop.shortcuts），只存与默认不同的项；
 * - 全局、编辑器和工作区可同时激活，不允许重叠命令占用同一组键；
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
  { id: "app.search", titleKey: "shortcuts.app.search", scope: "global", defaultKeys: "Mod+Shift+F", rebindable: true },
  { id: "app.sidebar", titleKey: "shortcuts.app.sidebar", scope: "global", defaultKeys: "Mod+Shift+B", rebindable: true },
  { id: "app.togglePet", titleKey: "shortcuts.app.togglePet", scope: "global", defaultKeys: "Mod+Shift+P", rebindable: true },
  { id: "editor.quickOpen", titleKey: "shortcuts.editor.quickOpen", scope: "editor", defaultKeys: "Mod+P", rebindable: true },
  { id: "editor.aiRewrite", titleKey: "shortcuts.editor.aiRewrite", scope: "editor", defaultKeys: "Mod+K", rebindable: true },
  { id: "editor.toggleTree", titleKey: "shortcuts.editor.toggleTree", scope: "editor", defaultKeys: "Mod+B", rebindable: true },
  { id: "editor.save", titleKey: "shortcuts.editor.save", scope: "editor", defaultKeys: "Mod+S", rebindable: false },
  { id: "workspace.newTerminal", titleKey: "shortcuts.workspace.newTerminal", scope: "workspace", defaultKeys: "Mod+T", rebindable: true }
];

const STORAGE_KEY = "myagent.desktop.shortcuts";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

const MODIFIERS = ["Mod", "Control", "Alt", "Shift"] as const;
const STANDALONE_KEYS = /^F(?:[1-9]|1[0-9]|2[0-4])$/i;
const UNUSABLE_KEYS = /^(?:Meta|Control|Shift|Alt|OS|Dead|Process|Unidentified|Escape|Tab)$/i;
let bindings: Record<string, string> | null = null;

function canonicalKeys(keys: string): string | null {
  const parts = keys.trim().split("+").map((part) => part.trim());
  const key = parts.pop();
  const mods = new Set(parts.map((part) => part.toLowerCase()));
  if (!key || UNUSABLE_KEYS.test(key) || /\s/u.test(key) || mods.size !== parts.length
      || parts.some((part) => !MODIFIERS.some((modifier) => modifier.toLowerCase() === part.toLowerCase()))) return null;
  // On non-Mac keyboards Mod already denotes Control.
  if (!IS_MAC && mods.delete("control")) mods.add("mod");
  const requiredModifier = mods.has("mod") || mods.has("alt") || (IS_MAC && mods.has("control"));
  if (!requiredModifier && !STANDALONE_KEYS.test(key)) return null;
  return [...MODIFIERS.filter((mod) => mods.has(mod.toLowerCase())), key].join("+");
}

export function canBindShortcut(keys: string): boolean { return canonicalKeys(keys) !== null; }

function readStoredBindings(raw: unknown): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return safe;
  const input = raw as Record<string, unknown>;
  for (const command of SHORTCUT_COMMANDS) {
    if (!command.rebindable) continue;
    const keys = input[command.id];
    if (typeof keys === "string") {
      const canonical = keys === "" ? "" : canonicalKeys(keys);
      if (canonical !== null) safe[command.id] = canonical;
    }
  }
  return safe;
}
const listeners = new Set<() => void>();

function load(): Record<string, string> {
  if (bindings) return bindings;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    bindings = readStoredBindings(raw ? JSON.parse(raw) : undefined);
  } catch {
    bindings = {};
  }
  return bindings;
}

function persist(next: Record<string, string>, requirePersistence = false) {
  let saved = true;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    if (requirePersistence) return false;
    saved = false; // The settings UI may still use the session-only override.
  }
  bindings = next;
  for (const listener of listeners) listener();
  return saved;
}

export function subscribeShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 当前生效的绑定（用户覆盖优先） */
export function bindingOf(id: string): string {
  const custom = load();
  if (typeof custom[id] === "string") return custom[id];
  const keys = SHORTCUT_COMMANDS.find((c) => c.id === id)?.defaultKeys ?? "";
  // An older profile may already use one of the new defaults for another command.
  if ((id === "app.search" || id === "app.sidebar") &&
      Object.values(custom).some(binding => sameShortcut(binding, keys))) return "";
  return keys;
}

export function overrides(): Record<string, string> {
  return { ...load() };
}

/** 设为 null 表示恢复默认 */
export function setBinding(id: string, keys: string | null, requirePersistence = false): boolean {
  const command = SHORTCUT_COMMANDS.find((c) => c.id === id);
  if (!command?.rebindable) return false;
  const canonical = keys === "" ? "" : keys == null ? command.defaultKeys : canonicalKeys(keys);
  if (canonical === null || findConflicts(id, canonical).length) return false;
  const next = { ...load() };
  if (sameShortcut(canonical, command.defaultKeys)) delete next[id];
  else next[id] = canonical;
  const saved = persist(next, requirePersistence);
  return !requirePersistence || saved;
}

export function resetBindings() {
  persist({});
}

/** All three scopes can be active together in a split workspace. */
export function findConflicts(id: string, keys: string): ShortcutCommand[] {
  if (!keys) return [];
  return SHORTCUT_COMMANDS.filter((c) => c.id !== id && sameShortcut(bindingOf(c.id), keys));
}

export function sameShortcut(left: string, right: string): boolean {
  const a = canonicalKeys(left);
  const b = canonicalKeys(right);
  return a !== null && b !== null ? a.toLowerCase() === b.toLowerCase() : left.toLowerCase() === right.toLowerCase();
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
  if (e.isComposing || e.keyCode === 229 || e.getModifierState?.("AltGraph") || !key
      || /^(?:Meta|Control|Shift|Alt|OS|Dead|Process|Unidentified)$/i.test(key)) return null;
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
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey
      || event.getModifierState?.("AltGraph")) return false;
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
        const keys = bindingOf(id);
        if (!canBindShortcut(keys) || !matchesBinding(e, keys)) continue;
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
