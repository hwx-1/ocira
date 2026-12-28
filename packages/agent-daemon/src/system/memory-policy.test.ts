import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DaemonDatabase } from "../db/sqlite.js";
import { MemoryStore } from "../memory/storage/store.js";
import { localModel } from "../rag/model.js";
import { MemoryPolicyStore } from "../memory/storage/policy.js";
import { EngineSettingsStore } from "./settings.js";

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "memory-authority-"));
  const file = path.join(dir, "settings.json");
  const database = path.join(dir, "test.sqlite");
  const open = () => {
    const db = new DaemonDatabase(database);
    const settings = new EngineSettingsStore(file);
    settings.bindMemoryPolicy(new MemoryPolicyStore(db.db));
    return { db, settings };
  };
  let app = open();
  onTestFinished(() => {
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { file, get settings() { return app.settings; }, get db() { return app.db; },
    restart() { app.db.close(); app = open(); } };
}

it("persists a revocation through a failed settings.json projection, stale files, restart and repair", () => {
  const app = fixture();
  app.settings.update({ personalization: { memoryEnabled: true, memoryAutoGenerate: true } });
  const before = app.settings.memoryState()!;
  const notifications: string[] = [];
  app.settings.onChange(() => notifications.push(app.settings.memoryProjection()!));
  const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("simulated-full"); });
  try {
    expect(() => app.settings.update({ personalization: { memoryEnabled: false } })).toThrow(/旧版设置尚未同步/);
  } finally { rename.mockRestore(); }
  expect(JSON.parse(readFileSync(app.file, "utf8")).personalization.memoryEnabled).toBe(true);
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  const closed = app.settings.memoryState()!;
  expect(closed).toMatchObject({ memoryEnabled: false, memoryAutoGenerate: true, projectionState: "failed",
    readEpoch: before.readEpoch + 1, saveEpoch: before.saveEpoch + 1 });
  expect(notifications).toEqual(["failed"]);
  app.restart();
  expect(app.settings.memoryState()).toEqual(closed);
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  app.settings.onChange(() => notifications.push(app.settings.memoryProjection()!));
  app.settings.update({ personalization: { memoryEnabled: false } });
  expect(notifications).toEqual(["failed", "in_sync"]);
  app.settings.update({ browser: { allowPopups: true } });
  expect(JSON.parse(readFileSync(app.file, "utf8")).personalization.memoryEnabled).toBe(false);
  expect(app.settings.memoryState()).toEqual({ ...closed, projectionState: "in_sync" });
  app.restart();
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  app.settings.update({ personalization: { memoryEnabled: true } });
  expect(app.settings.memoryState()).toMatchObject({ readEpoch: before.readEpoch + 2, saveEpoch: before.saveEpoch + 2 });
});

it("fails closed for an unreadable or missing compatibility file and denies silent grants", () => {
  const app = fixture();
  app.settings.update({ personalization: { memoryEnabled: false } });
  unlinkSync(app.file);
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  writeFileSync(app.file, '{"personalization":{"memoryEnabled":true,"memoryAutoGenerate":true}}');
  expect(app.settings.get().personalization).toMatchObject({ memoryEnabled: false, memoryAutoGenerate: false });
  app.settings.update({ personalization: { memoryEnabled: true } });
  writeFileSync(app.file, '{');
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
  app.restart();
  expect(app.settings.get().personalization.memoryEnabled).toBe(false);
});

it("keeps an unrelated task eligible on deletion, including rollback and a concurrent consent change", () => {
  const app = fixture();
  const before = app.settings.memoryState();
  const db = app.db;
  const stored = db.addMemory({ id: "test", scope: "global", content: "test" });
  expect(() => db.transaction(() => {
    expect(db.deleteMemory(stored.id)).toBe(true);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(db.getMemory(stored.id)).toEqual(stored);
  expect(db.deleteMemory(stored.id)).toBe(true);
  expect(app.settings.memoryState()).toEqual(before);
  const other = new MemoryPolicyStore(db.db);
  const newer = other.begin({ memoryEnabled: false, memoryAutoGenerate: false, memorySemanticSearch: false }, before!.revision);
  expect(() => app.settings.update({ personalization: { memoryAutoGenerate: true } })).toThrow(/刷新/);
  expect(app.settings.memoryState()).toEqual(newer);
});

it("does not load a memory encoder until local enhancement is selected and stops on revocation", () => {
  const app = fixture();
  const load = vi.fn(localModel);
  const store = new MemoryStore(app.db.db, load);
  const search = () => store.memoryContextCandidates(undefined, undefined, { query: "任务对账" });
  const save = (id: string) => store.addMemory({ id, scope: "global", content: "任务对账 " + id });
  save("first");
  expect(search().some(row => row.id === "first")).toBe(true);
  expect(load).not.toHaveBeenCalled();
  const initial = app.settings.memoryState()!;
  expect(initial.memorySemanticSearch).toBe(false);
  app.settings.update({ personalization: { memorySemanticSearch: true } });
  expect(app.settings.memoryState()).toMatchObject({ memorySemanticSearch: true, readEpoch: initial.readEpoch,
    saveEpoch: initial.saveEpoch, revision: initial.revision + 1 });
  save("second");
  search();
  expect(load).toHaveBeenCalled();
  const unavailable = new MemoryStore(app.db.db, () => undefined);
  expect(unavailable.semanticStatus()).toBe("unavailable");
  expect(unavailable.memoryContextCandidates(undefined, undefined, { query: "任务对账" })).not.toHaveLength(0);
  app.restart();
  expect(app.settings.memoryState()?.memorySemanticSearch).toBe(true);
  app.settings.update({ personalization: { memorySemanticSearch: false } });
  load.mockClear();
  const reopened = new MemoryStore(app.db.db, load);
  expect(reopened.semanticStatus()).toBe("off");
  reopened.memoryContextCandidates(undefined, undefined, { query: "任务对账" });
  expect(load).not.toHaveBeenCalled();
  writeFileSync(app.file, '{"personalization":{"memorySemanticSearch":true}}');
  expect(app.settings.memoryState()?.memorySemanticSearch).toBe(false);
});
