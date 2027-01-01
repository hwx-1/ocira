import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopSearch, searchDestinations } from "./DesktopSearch";
import { bindingOf, findConflicts } from "../lib/shortcuts";
import { normalizeDesktopPrefs } from "../lib/prefs";
import { useShell } from "../store/shell";

const destinations = [
  { id: "1", name: "SearchPanel", section: "任务", hint: "ocira", run: vi.fn() },
  { id: "2", name: "SearchPanel", section: "任务", hint: "other", run: vi.fn() },
  { id: "3", name: "Ocira", section: "项目", hint: "/projects/ocira", run: vi.fn() }
];

describe("desktop navigation", () => {
  it("filters duplicate task names by project and ignores case and repeated spaces", () => {
    expect(searchDestinations(destinations, "  ocira   SEARCH ")).toEqual([destinations[0]]);
    expect(searchDestinations(destinations, "项目 ocira")).toEqual([destinations[2]]);
    expect(searchDestinations(destinations, "missing")).toEqual([]);
    expect(searchDestinations(destinations, " ")).toHaveLength(3);
    expect(destinations.every(item => !item.run.mock.calls.length)).toBe(true);
  });

  it("exposes the selected search result without moving focus out of the input", () => {
    const html = renderToStaticMarkup(<DesktopSearch items={destinations} onClose={() => {}} />);
    expect(html.match(/role="option"/g)).toHaveLength(3);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain("aria-activedescendant");
  });

  it("keeps the editor bindings independent of shell commands", () => {
    for (const id of ["app.search", "app.sidebar"]) {
      expect(bindingOf(id)).toBeTruthy();
      expect(findConflicts(id, bindingOf(id))).toEqual([]);
    }
    expect(bindingOf("editor.aiRewrite")).toBe("Mod+K");
    expect(bindingOf("editor.toggleTree")).toBe("Mod+B");
  });

  it("gives a saved editor binding priority over newly introduced defaults", async () => {
    vi.resetModules();
    const saved = JSON.stringify({ "editor.quickOpen": "Mod+Shift+f" });
    vi.stubGlobal("localStorage", { getItem: () => saved, setItem: vi.fn() });
    try {
      const shortcuts = await import("../lib/shortcuts");
      expect(shortcuts.bindingOf("app.search")).toBe("");
      expect(shortcuts.bindingOf("editor.quickOpen")).toBe("Mod+Shift+f");
      expect(shortcuts.setBinding("editor.quickOpen", null)).toBe(true);
      expect(shortcuts.bindingOf("app.search")).toBe("Mod+Shift+F");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses an explicit boolean for reduced motion and accepts older profiles", () => {
    expect(normalizeDesktopPrefs({ reduceMotion: true }).reduceMotion).toBe(true);
    expect(normalizeDesktopPrefs({ reduceMotion: "false" }).reduceMotion).toBe(false);
    expect(normalizeDesktopPrefs({}).reduceMotion).toBe(false);
  });
});

describe("manual task details", () => {
  const initial = useShell.getState();
  afterEach(() => {
    vi.unstubAllGlobals();
    useShell.setState(initial, true);
  });

  it("keeps the dock closed until requested and hides task details without changing the saved layout", () => {
    const save = vi.fn();
    vi.stubGlobal("localStorage", { setItem: save });
    expect(initial).toMatchObject({ dockTab: null, dockOpen: false, dockTabs: [] });
    initial.openDockTab("summary");
    expect(useShell.getState()).toMatchObject({ dockTab: "summary", dockOpen: true });
    save.mockClear();
    initial.hideTaskSummary();
    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockTabs: ["summary"], dockMaximized: false });
    expect(save).not.toHaveBeenCalled();
  });

  it("does not take over an active tool or change saved width", () => {
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    initial.openDockTab("summary");
    initial.openDockTab("terminal");
    initial.setDockWidth(534, true);
    initial.hideTaskSummary();
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTab: "terminal", dockWidth: 534 });
    initial.setDockOpen(false);
    initial.hideTaskSummary();
    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockTab: "terminal", dockWidth: 534 });
  });
});
