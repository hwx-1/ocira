import {
  EDITOR_MIGRATION_PREFERENCES, isEditorMigrationDeviceValue,
  type EditorMigrationDeviceChange, type EditorMigrationDeviceState, type EditorMigrationPreview,
  type EditorMigrationReceipt, type EditorMigrationReviewItem, type EditorMigrationSourceRequest, type EditorMigrationValue,
} from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";
import { applyPrefs, DEFAULT_PREFS, loadPrefs, notifyPrefsChanged, savePrefs, type DesktopPrefs } from "./prefs";
import { bindingOf, overrides, setBinding, SHORTCUT_COMMANDS, sameShortcut } from "./shortcuts";

export type {
  EditorMigrationDeviceChange, EditorMigrationDeviceState, EditorMigrationItem, EditorMigrationItemKind,
  EditorMigrationPreview, EditorMigrationReceipt, EditorMigrationReviewItem, EditorMigrationSource,
  EditorMigrationSourceRequest, EditorMigrationSourceResult, EditorMigrationValue,
} from "@myagent/protocol-sdk";

export const canMigrateEditors = typeof window !== "undefined" &&
  ("__TAURI_INTERNALS__" in window || (import.meta.env.DEV && window.location.pathname === "/mock.html"
    && !new URLSearchParams(window.location.search).has("daemon")));

type PrefKey = typeof EDITOR_MIGRATION_PREFERENCES[number];
type MigrationPrefs = Pick<DesktopPrefs, PrefKey>;

// Default-like values have no retained override unless a settings palette proves otherwise.
export function readMigrationDeviceState(): EditorMigrationDeviceState {
  const prefs = loadPrefs();
  const bindings = overrides();
  const values: EditorMigrationDeviceState["values"] = {};
  const explicit: string[] = [];
  for (const key of EDITOR_MIGRATION_PREFERENCES) {
    values[key] = prefs[key];
    if (key === "codeFontFamily" && [prefs.lightPalette, prefs.darkPalette].some(p => p.codeFontFamily !== undefined)) {
      // A top-level import would not reliably affect this theme-specific preference.
      values[key] = prefs.darkPalette.codeFontFamily ?? prefs.lightPalette.codeFontFamily ?? prefs[key];
      explicit.push(key);
    } else if (prefs[key] !== DEFAULT_PREFS[key]) explicit.push(key);
  }
  for (const command of SHORTCUT_COMMANDS) {
    const key = `shortcut:${command.id}`;
    values[key] = bindingOf(command.id);
    if (Object.hasOwn(bindings, command.id)) explicit.push(key);
  }
  return { values, explicit };
}

export function migrationValueMatches(key: string, a: EditorMigrationValue | undefined, b: EditorMigrationValue): boolean {
  if (key.startsWith("shortcut:") && typeof a === "string" && typeof b === "string") return sameShortcut(a, b);
  return a === b;
}

/** Compare immediately before writing. Never reapply over settings changed after the preview. */
export function applyMigrationDeviceChanges(changes: EditorMigrationDeviceChange[]): string[] {
  const failed = new Set<string>();
  const pendingPrefs: PrefKey[] = [];
  const updatedPrefs: MigrationPrefs = loadPrefs();
  for (const { key, before, after } of changes) {
    if (!isEditorMigrationDeviceValue(key, before) || !isEditorMigrationDeviceValue(key, after)) {
      failed.add(key); continue;
    }
    const device = readMigrationDeviceState();
    const actual = device.explicit.includes(key) ? device.values[key] : null;
    if (key.startsWith("shortcut:")) {
      // Calling setBinding (even on matching replay) verifies collisions and persistence.
      if (!(migrationValueMatches(key, actual, before) || migrationValueMatches(key, actual, after))
          || !setBinding(key.slice(9), typeof after === "string" ? after : null, true)) failed.add(key);
      continue;
    }
    const prefKey = key as PrefKey;
    // A theme-specific setting may have appeared since preview; never change it indirectly.
    if (prefKey === "codeFontFamily" && [loadPrefs().lightPalette, loadPrefs().darkPalette].some(p => p.codeFontFamily !== undefined)) {
      failed.add(key); continue;
    }
    if (!migrationValueMatches(key, actual, before) && !migrationValueMatches(key, actual, after)) {
      failed.add(key); continue;
    }
    Object.assign(updatedPrefs, { [prefKey]: after ?? DEFAULT_PREFS[prefKey] });
    pendingPrefs.push(prefKey);
  }
  if (pendingPrefs.length) {
    const patch = Object.fromEntries(pendingPrefs.map(key => [key, updatedPrefs[key]]));
    if (!savePrefs({ ...loadPrefs(), ...patch }, true)) pendingPrefs.forEach(key => failed.add(key));
    applyPrefs(loadPrefs());
    notifyPrefsChanged();
  }
  return [...failed];
}

const DEVICE_RESULT_KEY = "ocira.desktop.editorMigration.confirmations.v1";
type DeviceConfirmation = { id: string; failedKeys: string[] };
const confirmations = new Map<string, string[]>();
function loadConfirmations(): DeviceConfirmation[] {
  try {
    const record: unknown = JSON.parse(localStorage.getItem(DEVICE_RESULT_KEY) ?? "[]");
    return Array.isArray(record) ? record.slice(-64).filter((entry): entry is DeviceConfirmation =>
      entry && typeof entry.id === "string" && entry.id.length <= 160 && Array.isArray(entry.failedKeys)
      && entry.failedKeys.length <= 16 && entry.failedKeys.every((key: unknown) => typeof key === "string")) : [];
  } catch {
    return [];
  }
}
function saveConfirmation(id: string, failedKeys: string[]) {
  confirmations.set(id, failedKeys);
  if (confirmations.size > 64) confirmations.delete(confirmations.keys().next().value!);
  try {
    localStorage.setItem(DEVICE_RESULT_KEY, JSON.stringify([...loadConfirmations().filter(entry => entry.id !== id),
      { id, failedKeys }].slice(-64)));
  } catch { /* The in-process journal still prevents a second write. */ }
}

function assertLocal() {
  if (!canMigrateEditors) throw new Error("Editor migration is only available on this desktop.");
}

async function finishDeviceChanges(receipt: EditorMigrationReceipt, operation: "apply" | "undo"): Promise<EditorMigrationReceipt> {
  if (!receipt.devicePending || !receipt.deviceChanges?.length) return receipt;
  const key = `${receipt.batchId}:${operation}`;
  const attempted = confirmations.get(key) ?? loadConfirmations().find(entry => entry.id === key)?.failedKeys;
  // If the acknowledgement was lost, only retry the acknowledgement. Do not
  // reinstall a preference the user cleared between attempts.
  const failedKeys = attempted ?? applyMigrationDeviceChanges(receipt.deviceChanges);
  if (!attempted) saveConfirmation(key, failedKeys);
  try {
    const updated = await daemonRpc.request<EditorMigrationReceipt>("migration.deviceResult", { batchId: receipt.batchId, operation, failedKeys });
    return failedKeys.length ? { ...updated, deviceConflicts: failedKeys } : updated;
  } catch {
    // The database part is already committed. Keep its receipt and allow the
    // user to retry local confirmation rather than reporting the batch failed.
    return { ...receipt, deviceConflicts: failedKeys };
  }
}

export const editorMigrationRpc = {
  async preview({ sources }: { sources: EditorMigrationSourceRequest[] }) {
    assertLocal();
    return daemonRpc.request<EditorMigrationPreview>("migration.preview", { sources, device: readMigrationDeviceState() });
  },
  async apply({ token, ids }: { token: string; ids: string[] }) {
    assertLocal();
    const receipt = await daemonRpc.request<EditorMigrationReceipt>("migration.apply", { token, ids, device: readMigrationDeviceState() });
    return finishDeviceChanges(receipt, "apply");
  },
  async undo({ batchId }: { batchId: string }) {
    assertLocal();
    const receipt = await daemonRpc.request<EditorMigrationReceipt>("migration.undo", { batchId, device: readMigrationDeviceState() });
    return finishDeviceChanges(receipt, "undo");
  },
  async retryDevice(receipt: EditorMigrationReceipt) {
    assertLocal();
    // Refresh pending state from the engine. The caller can only identify the batch.
    const current = (await editorMigrationRpc.receipts()).find(row => row.batchId === receipt.batchId);
    if (!current) throw new Error("This import receipt is no longer available.");
    return finishDeviceChanges(current, current.undoneAt ? "undo" : "apply");
  },
  async receipts(): Promise<EditorMigrationReceipt[]> {
    assertLocal();
    return daemonRpc.request<EditorMigrationReceipt[]>("migration.receipts", {});
  },
  async review() {
    assertLocal();
    return daemonRpc.request<EditorMigrationReviewItem[]>("migration.review", {});
  },
  async dismiss({ id }: { id: string }) {
    assertLocal();
    return daemonRpc.request<{ deleted: boolean }>("migration.dismiss", { id });
  },
};
