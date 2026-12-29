import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../lib/i18n";
import type { EditorMigrationItem as Item, EditorMigrationPreview } from "../lib/editor-migration";
import { buildScanRequests, initialScanOptions, initialMigrationSelection, needsProject, toggleMigrationItem } from "../lib/editor-migration-model";
import { MigrationModal, MigrationPanel, PreviewItems } from "./MigrationWizard";

const project: Item = { kind: "project", id: "p", source: "codex", projectPath: "/dev/test", title: "Project", status: "new", selected: true };
const history: Item = { ...project, id: "h", kind: "history", title: "History" };
const pref: Item = { kind: "preference", id: "t1", source: "vscode", key: "theme", title: "Theme", value: "dark", current: "light", status: "new", selected: true };
const conflict: Item = { ...pref, id: "t2", source: "cursor", value: "system", status: "conflict" };
const unsupported: Item = { ...pref, id: "skill", kind: "skill", title: "<img src=x>", status: "unsupported", reason: "incompatible" };
const items = [project, history, pref, conflict, unsupported];
const preview: EditorMigrationPreview = { token: "sensitive-preview-token", expiresAt: 9999,
  sources: [{ source: "cursor", status: "denied", warnings: ["folder denied"] }], items };

afterEach(() => setLanguage("zh"));
describe("editor migration dialogs", () => {
  it("offers skip without opening any source, keeps settings inert, and gates non-native contexts", () => {
    const props = { connected: true, onClose: vi.fn() };
    const first = render(<MigrationModal {...props} open />);
    expect(first).toContain('role="dialog"');
    expect(first).toContain("欢迎使用 Ocira");
    expect(first).toContain("直接开始");
    expect(first).toContain("请在 Ocira 桌面端使用本机迁移");
    expect(first).toContain("扫描所选来源");
    for (const label of ["VS Code", "Cursor", "Codex"]) {
      const source = first.match(new RegExp('<button[^>]*aria-label="' + label + '"[^>]*>'))?.[0];
      expect(source).toContain('role="checkbox"');
      expect(source).toContain('aria-checked="false"');
    }
    expect(first).not.toContain("导入结果");
    expect(render(<MigrationModal {...props} open={false} />)).toBe("");
    const panel = render(<MigrationPanel connected />);
    expect(panel).not.toContain('role="dialog"');
    expect(panel).toContain("待审阅");
    expect(panel).toContain("导入记录");
  });

  it("keeps the English-first path localized", () => {
    setLanguage("en");
    const first = render(<MigrationModal connected open onClose={() => {}} />);
    expect(first).toContain("Start fresh");
    expect(first).toContain("Scan selected sources");
    expect(first).not.toMatch(/[\u4E00-\u9FFF]/u);
  });

  it("shows before/after, conflict, error, and disabled dependency states without leaking a token or interpreting HTML", () => {
    const html = render(<PreviewItems preview={preview} ids={new Set()} locked={false} toggle={() => {}} />);
    expect(html).toContain("浅色");
    expect(html).toContain("深色");
    expect(html).toContain("没有读取权限");
    expect(html).toContain("保留当前");
    expect(html).toContain("请先勾选对应项目");
    expect(html).toContain("只读归档");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain(preview.token);
  });
});

describe("migration consent and conflicts", () => {
  it("only submits selected sources; no hidden directory, unselected AI data or blank paths", () => {
    const input = initialScanOptions();
    expect(buildScanRequests(input)).toEqual([]);
    Object.assign(input.choices.codex, { history: false, enabled: true, root: " /demo ", historyProjectPath: "/private" });
    Object.assign(input.choices.vscode, { history: true, rules: true, root: "/hidden" });
    expect(buildScanRequests(input)).toEqual([{ source: "codex", preferences: true, projects: true, root: "/demo", history: false, rules: false }]);
    input.preferences = input.projects = false;
    expect(buildScanRequests(input)).toEqual([]);
    input.choices.codex.history = true;
    expect(buildScanRequests(input)[0]).toMatchObject({ history: true, historyProjectPath: "/private", preferences: false, projects: false });
  });
  it("defaults only to compatible new prefs/projects even when an upstream selected flag is wrong", () => {
    expect(initialMigrationSelection([...items, { ...project, id: "z", source: "vscode" },
      { ...pref, kind: "rule", id: "r" }, { ...pref, kind: "skill", id: "s" }, { ...pref, status: "existing", id: "x" }]))
      .toEqual(new Set(["p", "t1"]));
  });
  it("replaces a conflicting key, never selects unsupported entries, and does not mutate the prior selection", () => {
    const before = initialMigrationSelection(items);
    const after = toggleMigrationItem(items, before, conflict);
    expect(before).toEqual(new Set(["p", "t1"]));
    expect(after).toEqual(new Set(["p", "t2"]));
    expect(toggleMigrationItem(items, after, unsupported)).toBe(after);
  });
  it("blocks equal key combinations for two shortcut destinations across profiles", () => {
    const first: Item = { ...pref, kind: "shortcut", key: "shortcut:editor.quickOpen", value: "Mod+Alt+B" };
    const second: Item = { ...first, id: "shortcut2", key: "shortcut:editor.toggleTree", value: "Mod+Alt+b" };
    const selected = initialMigrationSelection([first, second]);
    expect(selected).toEqual(new Set([first.id]));
    expect(toggleMigrationItem([first, second], selected, second)).toEqual(new Set([second.id]));
  });
  it("does not silently (re)link histories after a required project is deselected", () => {
    expect(needsProject(history, items, new Set())).toBe(true);
    expect(needsProject(history, [...items, { ...project, status: "existing", id: "dup" }], new Set())).toBe(true);
    expect(needsProject(history, [{ ...project, status: "existing" }], new Set())).toBe(false);
    const selected = toggleMigrationItem(items, initialMigrationSelection(items), history);
    expect(selected.has(history.id)).toBe(true);
    const withoutProject = toggleMigrationItem(items, selected, project);
    expect(withoutProject.has(history.id)).toBe(false);
    expect(toggleMigrationItem(items, withoutProject, history)).toEqual(withoutProject);
  });
});
