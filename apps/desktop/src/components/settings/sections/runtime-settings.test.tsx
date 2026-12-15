import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_ENGINE_SETTINGS, type ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFS } from "../../../lib/prefs";
import { GeneralSection } from "./GeneralSection";
import { SettingsProvider, type SettingsContextValue } from "../context";
import { executionPreset, updateVisibility, visibilityRows, visibilityState } from "./runtime-settings";

const snapshot = {
  logicalModels: [{ id: "logical-a", displayName: "Model A", capabilities: ["coding"], contextWindow: 100_000, fallbackIds: [] }],
  endpoints: [{ endpointId: "ep-a", logicalModelId: "logical-a", providerType: "openai-compatible", actualModelName: "model-a",
    maskedKey: "", weight: 1, enabled: true, status: "healthy", consecutiveFailures: 0, circuitOpenRemainingSec: 0, totalCalls: 0, avgLatencyMs: 0 }],
  taskModels: [{ id: "provider:test", logicalModelId: "provider:test", displayName: "Plugin model", source: "byok",
    actualModelName: "plugin", capabilities: ["coding"], enabled: true, available: true }],
  usageSummary: { totalCalls: 0, totalInputTokens: 0, totalOutputTokens: 0 }
} satisfies ModelPoolSnapshot;

describe("runtime settings", () => {
  it("keeps hidden models restorable after reloading a visibility-filtered gateway snapshot", () => {
    const ids = ["logical-a", "provider:missing"];
    const rows = visibilityRows(snapshot, ids);
    const model = rows.find(({ id }) => id === "logical-a")!;
    expect(model.name).toBe("Model A");
    expect(visibilityState(model, ids)).toBe("hidden");
    expect(updateVisibility(model, ids, true)).toEqual(["provider:missing"]);
    const orphan = rows.find(({ id }) => id === "provider:missing")!;
    expect(orphan.missing).toBe(true);
    expect(updateVisibility(orphan, ids, true)).toEqual(["logical-a"]);
    expect(rows.find(({ id }) => id === "provider:test")!.name).toBe("Plugin model");
  });

  it("resolves old per-channel/pending visibility overrides without touching other providers", () => {
    const ids = ["ep-a", "pending:logical-a", "unrelated"];
    const model = visibilityRows(snapshot, ids).find(({ id }) => id === "logical-a")!;
    expect(visibilityState(model, ids)).toBe("partial");
    expect(updateVisibility(model, ids, false)).toEqual(["unrelated", "logical-a"]);
    expect(updateVisibility(model, ids, true)).toEqual(["unrelated"]);
  });

  const execution = { ...DEFAULT_ENGINE_SETTINGS.execution, maxConcurrentTasks: 2 };
  it("does not falsely mark a preset active for custom limits", () => {
    expect(executionPreset(DEFAULT_ENGINE_SETTINGS.execution)).toBe("standard");
    expect(executionPreset(execution)).toBeUndefined();
  });

  it("renders actual limits and leaves device preferences usable while disconnected", () => {
    const noop = vi.fn();
    const value = {
      daemon: { settings: { ...DEFAULT_ENGINE_SETTINGS, execution }, loading: false, update: noop },
      prefs: DEFAULT_PREFS, connected: false, updatePrefs: noop
    } as unknown as SettingsContextValue;
    const html = renderToStaticMarkup(<SettingsProvider value={value}><GeneralSection /></SettingsProvider>);
    expect(html).toContain("本机引擎未连接");
    expect(html).toContain("自定义");
    expect(html).toMatch(/<select[^>]*aria-label="同时运行的任务"[^>]*disabled=""[^>]*>/);
    expect(html).toContain('<option value="2" selected="">2</option>');
    expect(html).toMatch(/<select[^>]*aria-label="语言"[^>]*>/);
    expect(html).not.toMatch(/<select[^>]*aria-label="语言"[^>]*disabled=""[^>]*>/);
  });
  it("blocks editing default fallbacks after an unsuccessful first settings read", () => {
    const noop = vi.fn();
    const value = {
      daemon: { settings: DEFAULT_ENGINE_SETTINGS, loading: false, ready: false, update: noop, refresh: noop },
      prefs: DEFAULT_PREFS, connected: true, updatePrefs: noop
    } as unknown as SettingsContextValue;
    const html = renderToStaticMarkup(<SettingsProvider value={value}><GeneralSection /></SettingsProvider>);
    expect(html).toContain("引擎设置尚未读取");
    expect(html).toContain("刷新");
    expect(html).toMatch(/<select[^>]*aria-label="同时运行的任务"[^>]*disabled=""[^>]*>/);
  });

});
