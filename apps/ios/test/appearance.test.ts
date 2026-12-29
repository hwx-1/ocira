import assert from "node:assert/strict";
import test from "node:test";
import { day, night } from "../src/theme/palette";

test("iOS login actions follow the surface while artwork keeps its own colors", () => {
  for (const [theme, bg, ink] of [[day, "#FFFFFF", "#000000"], [night, "#000000", "#FFFFFF"]] as const) {
    assert.equal(theme.bg, bg);
    assert.equal(theme.accent, ink);
    assert.equal(theme.accentContrast, bg);
    assert.equal(theme.accentSoft, theme.bgSubtle);
    assert.notEqual(theme.accentSoft, theme.bg);
    assert.notEqual(theme.sun, theme.accent);
    for (const value of [theme.accentSoft, theme.bgActive, theme.bgHover, theme.textSecondary,
      theme.userBubble, theme.bgElevated, theme.border, theme.thinkingBg]) {
      assert.match(value, /^#([\dA-F]{2})\1\1$/i);
    }
  }
});
