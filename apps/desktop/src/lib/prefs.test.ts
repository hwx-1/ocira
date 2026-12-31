import { afterEach, expect, test, vi } from "vitest";
import {
  applyPrefs,
  codeTypography,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_PREFS,
  DEFAULT_UI_FONT_SIZE,
  displayCodeFontSize,
  displayUiFontSize,
  ISOLATION_STORAGE_KEY,
  loadPrefs,
  monacoTypography,
  normalizeDesktopPrefs,
  parseThemeFile,
  savePrefs,
  themePalette,
  themePreferences,
  uiZoom
} from "./prefs";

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

test("aligns default interface and code font sizes with the 15px/14px desktop baseline", () => {
  expect(DEFAULT_UI_FONT_SIZE).toBe(15);
  expect(DEFAULT_CODE_FONT_SIZE).toBe(14);
  expect(uiZoom(DEFAULT_PREFS)).toBe(1);
  expect(displayUiFontSize(DEFAULT_PREFS)).toBe(15);
  expect(displayCodeFontSize(DEFAULT_PREFS)).toBe(14);
  expect(codeTypography(DEFAULT_PREFS).fontSize).toBe(14);
});

test("preserves the configured code size under interface zoom and resets cleanly", () => {
  const prefs = { ...DEFAULT_PREFS, uiFontSize: 20, codeFontSize: 15 };
  expect(displayUiFontSize(prefs)).toBe(20);
  expect(displayCodeFontSize(prefs)).toBe(15);
  expect(uiZoom(prefs)).toBeCloseTo(20 / 15);
  expect(codeTypography(prefs).fontSize * uiZoom(prefs)).toBeCloseTo(15);

  const scaled = { ...DEFAULT_PREFS, uiFontSize: 18, codeFontSize: null };
  expect(displayUiFontSize(scaled)).toBe(18);
  expect(uiZoom(scaled)).toBeCloseTo(18 / 15);
  expect(displayCodeFontSize(scaled)).toBe(14);
  expect(codeTypography(scaled).fontSize * uiZoom(scaled)).toBeCloseTo(14);

  const reset = { ...scaled, ...themePreferences(DEFAULT_PREFS) };
  expect(reset.uiFontSize).toBeNull();
  expect(reset.codeFontSize).toBeNull();
  expect(displayUiFontSize(reset)).toBe(15);
  expect(displayCodeFontSize(reset)).toBe(14);
  expect(uiZoom(reset)).toBe(1);
});

test("keeps code text at the displayed size under every interface zoom, including legacy presets", () => {
  const sizes = Array.from({ length: 17 }, (_, index) => 10 + index);
  const scales = [
    ...sizes.map(uiFontSize => ({ ...DEFAULT_PREFS, uiFontSize })),
    ...(["s", "m", "l"] as const).map(fontSize => ({ ...DEFAULT_PREFS, uiFontSize: null, fontSize }))
  ];
  for (const scale of scales) {
    for (const codeFontSize of [null, ...sizes]) {
      const prefs = { ...scale, codeFontSize };
      expect(codeTypography(prefs).fontSize * uiZoom(prefs)).toBeCloseTo(displayCodeFontSize(prefs));
      const editor = monacoTypography(prefs);
      expect(editor.fontSize).toBeGreaterThanOrEqual(6);
      expect(editor.fontSize * editor.hostZoom * uiZoom(prefs)).toBeCloseTo(displayCodeFontSize(prefs));
    }
  }
});

test("only compensates Monaco's minimum at the smallest effective code size", () => {
  const tiny = { ...DEFAULT_PREFS, uiFontSize: 26, codeFontSize: 10 };
  const editor = monacoTypography(tiny);
  expect(editor.fontSize).toBe(6);
  expect(editor.hostZoom).toBeCloseTo(25 / 26);
  expect(monacoTypography({ ...tiny, uiFontSize: 25 }).hostZoom).toBe(1);
  expect(monacoTypography({ ...tiny, codeFontSize: null }).hostZoom).toBe(1);
});

test("applies the effective code size for a single reset and for a full appearance reset", () => {
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", {
    documentElement: {
      dataset,
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => props.delete(k)
      }
    }
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false })
  });

  applyPrefs({ ...DEFAULT_PREFS, uiFontSize: 18, codeFontSize: 16 });
  expect(Number(props.get("--ui-zoom"))).toBeCloseTo(18 / 15);
  expect(Number.parseFloat(props.get("--code-font-size") ?? "0") * (18 / 15)).toBeCloseTo(16);

  applyPrefs({ ...DEFAULT_PREFS, uiFontSize: 18, codeFontSize: null });
  expect(Number(props.get("--ui-zoom"))).toBeCloseTo(18 / 15);
  expect(Number.parseFloat(props.get("--code-font-size") ?? "0") * (18 / 15)).toBeCloseTo(14);

  applyPrefs(DEFAULT_PREFS);
  expect(props.get("--ui-zoom")).toBe("1");
  expect(props.get("--code-font-size")).toBe("14px");
});

afterEach(() => vi.unstubAllGlobals());

test("invalid stored preferences fall back per field rather than losing the whole record", () => {
  const prefs = normalizeDesktopPrefs({
    theme: "bogus", lightPalette: null, darkPalette: { foreground: "red; background: yellow", accent: "blue" },
    language: "en", sendShortcut: "whenReady", defaultWorkspace: 5, defaultIsolation: "slow", showContextUsage: "no",
    voiceDictionary: ["word", null], voiceRecent: [{ text: "normal", at: 123 }, { text: "bad" }, null]
  });
  expect(prefs).toMatchObject({
    theme: "light", lightPalette: {}, darkPalette: { accent: "blue" },
    language: "en", sendShortcut: "enter", defaultWorkspace: "", defaultIsolation: "local", showContextUsage: false,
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

test("defaults to pure white light theme and crisp ink black accent", () => {
  expect(DEFAULT_PREFS.theme).toBe("light");
  expect(DEFAULT_PREFS.accent).toBe("ink");
  const patch = parseThemeFile({ theme: "light", accent: "blue", lightPalette: { accent: "ink" } });
  expect(patch).toMatchObject({ theme: "light", accent: "blue", lightPalette: { accent: "ink" } });
});
