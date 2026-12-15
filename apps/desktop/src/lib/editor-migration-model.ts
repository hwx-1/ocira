import type { EditorMigrationItem as Item, EditorMigrationSource as Source, EditorMigrationSourceRequest } from "./editor-migration";
import { sameShortcut } from "./shortcuts";

export const EDITORS = ["vscode", "cursor", "codex"] as const;
export const EDITOR_NAMES = { vscode: "VS Code", cursor: "Cursor", codex: "Codex" } as const;
export type SourceChoice = { enabled: boolean; root: string; history: boolean; historyProjectPath: string; rules: boolean };
export type ScanOptions = { preferences: boolean; projects: boolean; choices: Record<Source, SourceChoice> };

export function initialScanOptions(): ScanOptions {
  const choice = () => ({ enabled: false, root: "", history: false, historyProjectPath: "", rules: false });
  return { preferences: true, projects: true, choices: { vscode: choice(), cursor: choice(), codex: choice() } };
}

/** Do not carry a hidden directory, opt-in, or project binding into a later scan. */
export function buildScanRequests({ preferences, projects, choices }: ScanOptions): EditorMigrationSourceRequest[] {
  return EDITORS.flatMap(source => {
    const selection = choices[source];
    if (!selection.enabled) return [];
    const history = source !== "vscode" && selection.history;
    const rules = source !== "vscode" && selection.rules;
    if (!preferences && !projects && !history && !rules) return [];
    const root = selection.root.trim();
    const path = selection.historyProjectPath.trim();
    return [{ source, preferences, projects, history, rules, ...(root && { root }), ...(history && path && { historyProjectPath: path }) }];
  });
}

const pathOf = (item: Item) => item.projectPath ?? item.key;
const cannotChoose = (item: Item) => item.status !== "new" && item.status !== "conflict";
function alternatives(a: Item, b: Item) {
  if (a.kind !== b.kind) return false;
  if (a.kind === "project") return !!pathOf(a) && pathOf(a) === pathOf(b);
  if (a.kind !== "shortcut" && a.kind !== "preference") return false;
  if (a.key && a.key === b.key) return true;
  return a.kind === "shortcut" && !!a.value && !!b.value && sameShortcut(String(a.value), String(b.value));
}

/** Only use a safe, unambiguous default. Opting in to read AI data is not consent to save it. */
export function initialMigrationSelection(items: Item[]): Set<string> {
  const chosen: Item[] = [];
  for (const item of items) {
    if (!item.selected || item.status !== "new" || !["preference", "project", "shortcut"].includes(item.kind)) continue;
    if (!chosen.some(other => alternatives(item, other))) chosen.push(item);
  }
  return new Set(chosen.map(item => item.id));
}

/** When a history depends on a new project, require its explicit inclusion in this batch.
 * The daemon marks missing/unbound project paths unsupported, and may omit registered ones. */
export function needsProject(item: Item, items: Item[], selected: Set<string>) {
  if (item.kind !== "history" || !item.projectPath || cannotChoose(item)) return false;
  const matches = items.filter(p => p.kind === "project" && pathOf(p) === item.projectPath);
  // A repeated source can be marked "existing" because another source already
  // offered it, even though its directory is not yet registered.
  return matches.some(p => p.status === "new") && !matches.some(p => selected.has(p.id));
}

export function toggleMigrationItem(items: Item[], selected: Set<string>, item: Item): Set<string> {
  if (cannotChoose(item) || needsProject(item, items, selected)) return selected;
  const next = new Set(selected);
  if (!next.delete(item.id)) {
    for (const other of items) if (alternatives(item, other)) next.delete(other.id);
    next.add(item.id);
  }
  if (item.kind === "project") {
    for (const other of items) {
      if (next.has(other.id) && needsProject(other, items, next)) next.delete(other.id);
    }
  }
  return next;
}
