import { expect, it, vi } from "vitest";
import { DaemonDatabase } from "./sqlite.js";
import { MemoryStore } from "../memory/storage/store.js";
import { MemoryPolicyStore } from "../memory/storage/policy.js";
import { localModel } from "../rag/model.js";

it("serves lexical results while warming a cold local scope in bounded revocable steps", async () => {
  const db = new DaemonDatabase(":memory:");
  try {
    const authority = new MemoryPolicyStore(db.db);
    const start = authority.reconcile({ memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: false });
    const model = localModel()!;
    const embed = vi.fn(model.embed);
    const memory = new MemoryStore(db.db, () => ({ ...model, embed }), () => "desktop", true);
    memory.addAutomaticMemories({ scope: "global", contents: Array.from({ length: 2000 }, (_, i) => "配送服务配送时间 parcel_" + i) });
    const target = memory.addMemory({ id: "old", scope: "global", content: "数据库备份" });
    const before = authority.begin({ ...start, memorySemanticSearch: true }, start.revision);
    const read = (query: string) => memory.memoryContextCandidates(undefined, undefined, { query });
    expect(read("parcel_1900").some(row => row.content.includes("parcel_1900"))).toBe(true);
    expect(embed.mock.calls.length).toBeLessThan(128);
    expect(memory.semanticStatus()).toBe("building");
    for (let i = 0; i < 3; i++) read("parcel_1999");
    expect(embed.mock.calls.length).toBeLessThan(128);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(embed.mock.calls.length).toBeLessThan(512);
    const off = authority.begin({ ...before, memorySemanticSearch: false }, before.revision);
    const previous = embed.mock.calls.length;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(embed.mock.calls.length).toBe(previous);
    expect(memory.semanticStatus()).toBe("off");
    const old = db.db.prepare("SELECT id FROM memories WHERE content LIKE '%parcel_1999'").get() as { id: string };
    expect(memory.deleteMemory(old.id)).toBe(true);
    authority.begin({ ...off, memorySemanticSearch: true }, off.revision);
    read("Database backup");
    // Revoke or replace inputs after the queue started. The worker cannot
    // rely on a copied body, or forget a change behind its scan cursor.
    memory.updateMemory(target.id, "数据库备份流程");
    await vi.waitFor(() => expect(memory.semanticStatus()).toBe("local"), { timeout: 10000 });
    const recalled = read("Database backup").find(row => row.id === target.id);
    expect(recalled?.content).toBe("数据库备份流程");
    expect(recalled?.similarity).toBeGreaterThan(0);
    expect(db.db.prepare("SELECT 1 FROM memory_vector_entries WHERE memory_id=?").get(old.id)).toBeUndefined();
  } finally { db.close(); }
}, 15000);

it("aborts after an account switch, exposes a failed batch and retries without publishing partial vectors", async () => {
  const db = new DaemonDatabase(":memory:");
  const first = "a".repeat(64);
  let active = first;
  let shouldFail = false;
  const model = localModel()!;
  const embed = vi.fn((input: string) => {
    if (shouldFail && input.includes("route_code_")) throw new Error("fixture");
    return model.embed(input);
  });
  const memory = new MemoryStore(db.db, () => ({ ...model, embed }), () => active, true);
  try {
    const authority = new MemoryPolicyStore(db.db);
    const base = authority.reconcile({ memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: false });
    memory.addAutomaticMemories({ scope: "global", contents: Array.from({ length: 310 }, (_, i) => "配送 route_code_" + i) });
    const notifications: string[] = [];
    memory.onWarmupChanged(() => notifications.push(memory.semanticStatus()));
    authority.begin({ ...base, memorySemanticSearch: true }, base.revision);
    const query = () => memory.memoryContextCandidates(undefined, undefined, { query: "配送" });
    query();
    expect(memory.semanticStatus()).toBe("building");
    active = "b".repeat(64);
    expect(memory.semanticStatus()).toBe("local");
    const prior = embed.mock.calls.length;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(embed.mock.calls.length).toBe(prior);
    expect(query()).toEqual([]);
    active = first;
    shouldFail = true;
    expect(query().some(row => row.similarity !== undefined)).toBe(false);
    await vi.waitFor(() => expect(memory.semanticStatus()).toBe("unavailable"));
    shouldFail = false;
    expect(query().some(row => row.similarity !== undefined)).toBe(false);
    await vi.waitFor(() => expect(memory.semanticStatus()).toBe("local"));
    expect(notifications).toEqual(["building", "local", "building", "unavailable", "building", "local"]);
    expect(db.db.prepare("SELECT count(*) AS n FROM memory_vector_entries WHERE leaf IS NOT NULL").get()).toEqual({ n: 310 });
  } finally {
    memory.stopWarmup();
    db.close();
  }
});
