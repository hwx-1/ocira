import { afterEach, expect, test, vi } from "vitest";
import { codeTypography, DEFAULT_PREFS, displayUiFontSize, parseThemeFile, themePalette, themePreferences, normalizeDesktopPrefs, loadPrefs, savePrefs, ISOLATION_STORAGE_KEY } from "./prefs";

test("imports legacy appearance fields without changing unrelated preferences", () => {
  const patch = parseThemeFile({ theme: "light", background: "#abc", fontSize: "l", sendShortcut: "modEnter" });
  expect(patch).toMatchObject({ theme: "light", background: "#aabbcc", fontSize: "l", uiFontSize: null });
  expect(patch).not.toHaveProperty("sendShortcut");
});

test("round-trips each palette and allows dark mode to reset a legacy contrast", () => {
  const prefs = {
    ...DEFAULT_PREFS, themeContrast: 70,
    lightPalette: { background: "#f9f5ef" },
    darkPalette: { background: "#242424", themeContrast: null, codeFontFamily: '"Courier New"' }
  };
  const patch = parseThemeFile(JSON.parse(JSON.stringify(themePreferences(prefs))));
  expect(themePalette({ ...DEFAULT_PREFS, ...patch }, "light")).toMatchObject({ background: "#f9f5ef", themeContrast: 70 });
  expect(themePalette({ ...DEFAULT_PREFS, ...patch }, "dark")).toMatchObject({ background: "#242424", themeContrast: null });
});

test("preserves the configured code size under interface zoom", () => {
  const prefs = { ...DEFAULT_PREFS, uiFontSize: 20, codeFontSize: 15 };
  expect(displayUiFontSize(prefs)).toBe(20);
  expect(codeTypography(prefs).fontSize * (20 / 13)).toBeCloseTo(15);
});

afterEach(() => vi.unstubAllGlobals());

test("invalid stored preferences fall back per field rather than losing the whole record", () => {
  const prefs = normalizeDesktopPrefs({
    theme: "bogus", lightPalette: null, darkPalette: { foreground: "red; background: yellow", accent: "blue" },
    language: "en", sendShortcut: "whenReady", defaultWorkspace: 5, defaultIsolation: "slow", showContextUsage: "no",
    voiceDictionary: ["word", null], voiceRecent: [{ text: "normal", at: 123 }, { text: "bad" }, null]
  });
  expect(prefs).toMatchObject({
    theme: "system", lightPalette: {}, darkPalette: { accent: "blue" },
    language: "en", sendShortcut: "enter", defaultWorkspace: "", defaultIsolation: "worktree", showContextUsage: false,
    voiceDictionary: ["word"], voiceRecent: [{ text: "normal", at: 123 }]
  });
  expect(prefs.darkPalette).not.toHaveProperty("foreground");
});

test("quota failure retains setting for this launch, unrelated edits preserve the active isolation", () => {
  const entries = new Map([[ISOLATION_STORAGE_KEY, "local"]]);
  let fail = true;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { if (fail) throw new Error("quota"); entries.set(key, value); }
  });
  savePrefs({ ...DEFAULT_PREFS, language: "en" });
  expect(loadPrefs().language).toBe("en");
  fail = false;
  savePrefs({ ...loadPrefs(), theme: "dark" });
  expect(loadPrefs()).toMatchObject({ theme: "dark", language: "en" });
  expect(entries.get(ISOLATION_STORAGE_KEY)).toBe("local");
  savePrefs({ ...loadPrefs(), defaultIsolation: "local" });
  savePrefs({ ...loadPrefs(), defaultIsolation: "worktree" });
  expect(entries.get(ISOLATION_STORAGE_KEY)).toBe("worktree");
});

test("supports V2 coral accent as default and round-trips through theme files", () => {
  expect(DEFAULT_PREFS.accent).toBe("coral");
  const patch = parseThemeFile({ accent: "coral", darkPalette: { accent: "coral" } });
  expect(patch).toMatchObject({ accent: "coral", darkPalette: { accent: "coral" } });
});
