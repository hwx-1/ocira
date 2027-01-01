import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS } from "@myagent/protocol-sdk";
import { AppearanceSection } from "./AppearanceSection";
import { SettingsProvider, type SettingsContextValue } from "../context";
import { DEFAULT_PREFS, type DesktopPrefs } from "../../../lib/prefs";

function renderSection(overrides: Partial<DesktopPrefs> = {}) {
  const no = vi.fn();
  const context = {
    daemon: { settings: DEFAULT_ENGINE_SETTINGS, loading: false, update: no },
    prefs: { ...DEFAULT_PREFS, ...overrides },
    connected: true,
    updatePrefs: no
  } as unknown as SettingsContextValue;
  return renderToStaticMarkup(
    <SettingsProvider value={context}>
      <AppearanceSection />
    </SettingsProvider>
  );
}

describe("settings → appearance → typography defaults", () => {
  it("shows 15 px interface size and 14 px code size by default", () => {
    const html = renderSection();
    expect(html).toContain('aria-label="界面字号"');
    expect(html).toContain('title="15 px"');
    expect(html).toContain('aria-label="代码字号"');
    expect(html).toContain('title="14 px"');
  });

  it("reflects customized interface and code sizes accurately", () => {
    const html = renderSection({ uiFontSize: 18, codeFontSize: 16 });
    expect(html).toContain('title="18 px"');
    expect(html).toContain('title="16 px"');
  });
});
