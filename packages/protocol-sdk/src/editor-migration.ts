// Local desktop only. No credentials, executable configuration or live conversations.
export const EDITOR_MIGRATION_SOURCES = ["vscode", "cursor", "codex"] as const;
export type EditorMigrationSource = typeof EDITOR_MIGRATION_SOURCES[number];
export type EditorMigrationItemKind = "project" | "shortcut" | "preference" | "history" | "rule" | "skill";
export type EditorMigrationValue = string | number | boolean | null;

export interface EditorMigrationSourceRequest {
  source: EditorMigrationSource;
  root?: string;
  preferences?: boolean;
  projects?: boolean;
  history?: boolean;
  historyProjectPath?: string;
  rules?: boolean;
}
export interface EditorMigrationSourceResult {
  source: EditorMigrationSource;
  status: "ok" | "empty" | "missing" | "denied" | "unsupported" | "error";
  warnings: string[];
}

export const EDITOR_MIGRATION_PREFERENCES = ["theme", "codeFontSize", "codeFontFamily", "terminalPosition"] as const;
export const EDITOR_MIGRATION_SHORTCUTS = ["editor.quickOpen", "app.settings", "editor.toggleTree", "workspace.newTerminal"] as const;
export const EDITOR_MIGRATION_DEVICE_KEYS = [
  ...EDITOR_MIGRATION_PREFERENCES, ...EDITOR_MIGRATION_SHORTCUTS.map(id => `shortcut:${id}` as const)
];
export function isEditorMigrationDeviceValue(key: string, value: unknown): value is EditorMigrationValue {
  if (!EDITOR_MIGRATION_DEVICE_KEYS.some(candidate => candidate === key)) return false;
  if (value === null) return true; // reset or unset, never an imported source value
  if (key === "theme") return value === "system" || value === "light" || value === "dark";
  if (key === "terminalPosition") return value === "bottom" || value === "right";
  if (key === "codeFontSize") return typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 26;
  if (key === "codeFontFamily") {
    return typeof value === "string" && value.length <= 240 && (value === "" || value.split(",").every(part => {
      const name = part.trim();
      const quoted = (name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"));
      return /^[\p{L}\p{N}_-][\p{L}\p{N} ._+-]*$/u.test(quoted ? name.slice(1, -1).trim() : name);
    }));
  }
  return typeof value === "string" && value.length <= 45 && (value === "" ||
    /^(?:(?:Mod|Control|Alt|Shift)\+){0,4}(?:[\x21-\x2a\x2c-\x7e]|Space|Plus|Enter|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Left|Right|Up|Down)|F(?:[1-9]|1[0-9]|2[0-4]))$/iu.test(value));
}

export interface EditorMigrationDeviceState {
  values: Record<string, EditorMigrationValue>;
  explicit: string[];
}
export interface EditorMigrationDeviceChange {
  key: string;
  before: EditorMigrationValue;
  after: EditorMigrationValue;
}
export interface EditorMigrationItem {
  id: string;
  source: EditorMigrationSource;
  kind: EditorMigrationItemKind;
  title: string;
  key?: string;
  value?: EditorMigrationValue;
  current?: EditorMigrationValue;
  projectPath?: string;
  profile?: string;
  status: "new" | "conflict" | "existing" | "unsupported";
  reason?: string;
  selected: boolean;
}
export interface EditorMigrationPreview {
  token: string;
  expiresAt: number;
  sources: EditorMigrationSourceResult[];
  items: EditorMigrationItem[];
}
export interface EditorMigrationReceipt {
  batchId: string;
  createdAt: number;
  undoneAt?: number;
  added: number;
  skipped: number;
  failed: number;
  undone: number;
  projects: string[];
  details: Array<{ id?: string; title: string; status: "added" | "skipped" | "failed" | "undone"; reason?: string }>;
  deviceChanges?: EditorMigrationDeviceChange[];
  devicePending?: boolean;
  /** Renderer-only compare/persist failures; not a daemon acknowledgement. */
  deviceConflicts?: string[];
}
export interface EditorMigrationReviewItem {
  id: string;
  title: string;
  source: EditorMigrationSource;
  kind: "rule" | "skill";
  projectPath?: string;
  text: string;
}
