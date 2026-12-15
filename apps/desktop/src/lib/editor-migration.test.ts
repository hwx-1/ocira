import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyMigrationDeviceChanges, readMigrationDeviceState } from "./editor-migration";
import { DEFAULT_PREFS, loadPrefs, savePrefs } from "./prefs";
import { bindingOf, resetBindings, setBinding } from "./shortcuts";

let lockedStorage = false;
beforeEach(() => {
  lockedStorage = false;
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { if (lockedStorage) throw new Error("quota"); entries.set(key, value); },
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal("document", {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }
  });
  savePrefs(DEFAULT_PREFS);
  resetBindings();
});
afterEach(() => vi.unstubAllGlobals());

test("adds only approved values and compares before undo", () => {
  const key = "codeFontSize";
  expect(readMigrationDeviceState().explicit).not.toContain(key);
  expect(applyMigrationDeviceChanges([{ key, before: null, after: 17 }])).toEqual([]);
  expect(loadPrefs().codeFontSize).toBe(17);
  expect(readMigrationDeviceState().explicit).toContain(key);
  // Replaying after a lost acknowledgement recognizes the same device value.
  expect(applyMigrationDeviceChanges([{ key, before: null, after: 17 }])).toEqual([]);
  savePrefs({ ...loadPrefs(), codeFontSize: 19 });
  expect(applyMigrationDeviceChanges([{ key, before: 17, after: null }])).toEqual([key]);
  expect(loadPrefs().codeFontSize).toBe(19);
});

test("keeps local theme-specific fonts and excludes unrelated settings", () => {
  savePrefs({ ...DEFAULT_PREFS, darkPalette: { codeFontFamily: "Fira Code" } });
  expect(readMigrationDeviceState().explicit).toContain("codeFontFamily");
  expect(applyMigrationDeviceChanges([
    { key: "codeFontFamily", before: null, after: "Monaco" },
    { key: "defaultFileOpener", before: null, after: "untrusted.exe" },
  ])).toEqual(["codeFontFamily", "defaultFileOpener"]);
  expect(loadPrefs().darkPalette.codeFontFamily).toBe("Fira Code");
  expect(loadPrefs().defaultFileOpener).toBe("");
});

test("does not shadow occupied or fixed shortcuts; clears only its own override", () => {
  const key = "shortcut:editor.quickOpen";
  expect(readMigrationDeviceState().values["shortcut:editor.save"]).toBe("Mod+S");
  expect(applyMigrationDeviceChanges([
    { key, before: null, after: "Mod+S" },
    { key: "shortcut:editor.save", before: null, after: "Mod+Z" },
  ])).toEqual([key, "shortcut:editor.save"]);
  expect(applyMigrationDeviceChanges([{ key, before: null, after: "Mod+J" }])).toEqual([]);
  expect(bindingOf("editor.quickOpen")).toBe("Mod+J");
  expect(applyMigrationDeviceChanges([{ key, before: "Mod+J", after: null }])).toEqual([]);
  expect(bindingOf("editor.quickOpen")).toBe("Mod+P");
  setBinding("editor.quickOpen", "Mod+Y");
  expect(applyMigrationDeviceChanges([{ key, before: null, after: "Mod+J" }])).toEqual([key]);
  expect(bindingOf("editor.quickOpen")).toBe("Mod+Y");
});

test("storage failures do not install even a session-only value or report it saved", () => {
  lockedStorage = true;
  expect(applyMigrationDeviceChanges([
    { key: "theme", before: null, after: "dark" },
    { key: "shortcut:editor.quickOpen", before: null, after: "Mod+J" },
  ])).toEqual(expect.arrayContaining(["theme", "shortcut:editor.quickOpen"]));
  expect(loadPrefs().theme).toBe("system");
  expect(bindingOf("editor.quickOpen")).toBe("Mod+P");
});
