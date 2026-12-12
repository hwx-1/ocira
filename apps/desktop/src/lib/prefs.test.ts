import { expect, test } from "vitest";
import { codeTypography, DEFAULT_PREFS, displayUiFontSize, parseThemeFile, themePalette, themePreferences } from "./prefs";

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
