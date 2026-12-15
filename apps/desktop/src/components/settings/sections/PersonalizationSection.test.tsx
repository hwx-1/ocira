import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS } from "@myagent/protocol-sdk";
import { PersonalizationSection } from "./PersonalizationSection";
import { SettingsProvider, type SettingsContextValue } from "../context";
import type { ManagedMemory } from "../../../lib/memory-manager";

const entry: ManagedMemory = { id: "m", scope: "global", projectPath: null, botId: null, content: "所有回复用中文。", createdAt: 1, updatedAt: 1 };

function render(memories: ManagedMemory[], connected = true, ready = true, loadError?: string) {
  const no = vi.fn();
  const context = {
    daemon: { settings: DEFAULT_ENGINE_SETTINGS, loading: false, update: no },
    prefs: { showSuggestedPrompts: true }, connected, updatePrefs: no,
    memoryManager: { memories, projects: [], bots: [], connected, ready, loadError,
      onRefresh: no, onAdd: no, onUpdate: no, onDelete: no }
  } as unknown as SettingsContextValue;
  return renderToStaticMarkup(<SettingsProvider value={context}><PersonalizationSection /></SettingsProvider>);
}

describe("settings → personalization → memories", () => {
  it("includes controls, settings help and legacy-safe display", () => {
    const html = render([entry]);
    expect(html).toContain("data-memory-manager");
    expect(html).toContain('data-memory-source="unknown"');
    expect(html).toContain('aria-label="编辑记忆"');
    expect(html).toContain('aria-label="删除记忆"');
    expect(html).not.toContain('aria-label="置顶记忆"');
    expect(html).toContain("记住全局偏好");
    expect(html).toContain("清空全部记忆");
  });

  it("displays real provenance, owner and pin support for populated rows", () => {
    const html = render([{ ...entry, scope: "project", projectPath: "/tmp/sample", source: "automatic", pinned: true, sourceTaskId: "task_71" }]);
    expect(html).toContain('data-memory-source="automatic"');
    expect(html).toContain('aria-label="取消置顶"');
    expect(html).toContain("来源任务：task_71");
    expect(html).toContain("sample");
  });

  it("shows connection errors with disabled mutation controls and avoids a false empty list", () => {
    const html = render([], false, false, "已拒绝连接");
    expect(html).toContain("已拒绝连接");
    expect(html).toContain("本机引擎未连接");
    expect(html).not.toContain("还没有保存的记忆");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?新增记忆<\/button>/);
  });
});
