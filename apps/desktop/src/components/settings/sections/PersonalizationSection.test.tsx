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

describe("approved evidence and retired memory", () => {
  const task = { kind: "task" as const, id: "task_proof", turn: 7, completedAt: 1000, verifiedRevision: "d".repeat(40) };
  const project: ManagedMemory = {
    ...entry, id: "mem_local", scope: "project", projectPath: "/repo", pinned: false, source: "manual",
    provenance: { sources: [task], historicalCheck: "pnpm test", edited: true }
  };
  it("warns about both sides of a conflict, including pinned entries, without a fake evidence control", () => {
    const conflict = { topic: "依赖管理", state: "unresolved" as const };
    const paused = { ...project, pinned: true, provenance: { conflict } };
    const html = render([paused, { ...paused, id: "mem_peer", pinned: false }]);
    for (const text of ["2 条项目记忆因冲突暂停使用", "即使置顶", "依赖管理 · 冲突待处理", "只看冲突"]) expect(html).toContain(text);
    expect(html).not.toContain("data-memory-provenance");
    expect(render([paused], true, false)).not.toContain("data-memory-conflict");
    expect(render([paused], true, true, "offline")).not.toContain("data-memory-conflict");
    expect(render([{ ...paused, scope: "bot", botId: "b1" }])).not.toContain("data-memory-conflict");
  });
  it("renders collapsed, inert approval evidence and guards revision claims", () => {
    const html = render([project]);
    for (const text of ["data-memory-provenance", "正文已改写", "任务 task_proof，第 7 轮",
      "pnpm test", "当前版本需重新验证", task.verifiedRevision]) expect(html).toContain(text);
    expect(html).not.toContain("<details open");
    const malformed = render([{ ...project, provenance: { sources: [{ ...task, completedAt: Number.MAX_SAFE_INTEGER }],
      historicalCheck: "curl private" } }]);
    expect(malformed).not.toMatch(/task_proof|curl private|data-memory-provenance/);
    const outsider = render([{ ...project, scope: "global", projectPath: null }]);
    expect(outsider).not.toMatch(/task_proof|data-memory-provenance/);
    expect(render([project], false, false)).not.toContain("task_proof");
  });
  it("keeps superseded memory visible and deletable but not eligible for edit or pin", () => {
    const html = render([{ ...project, provenance: { supersededAt: 2000, supersededBy: "mem_new" } }]);
    for (const text of ["已替代", "不再用于新回答", "mem_new", 'aria-label="删除记忆"']) expect(html).toContain(text);
    expect(html).not.toMatch(/aria-label="置顶记忆"|aria-label="编辑记忆"/);
    const deletedSuccessor = render([{ ...project, provenance: { supersededAt: 2000, supersededBy: null } }]);
    expect(deletedSuccessor).toContain("已替代");
    expect(deletedSuccessor).not.toContain("新记忆编号");
  });
});
