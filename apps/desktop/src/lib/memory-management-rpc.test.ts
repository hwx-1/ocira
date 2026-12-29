import { beforeEach, describe, expect, it, vi } from "vitest";
import { keepMemory, previewConflict, clearManagedMemories, createManagedMemory, loadManagedMemories, previewManagedClear,
  removeManagedMemory, updateManagedMemory, readMemoryPage, readMemoryReference,
  loadMemoryUsage, clearMemoryUsageLog, loadMemoryIndexStatus, rebuildMemoryIndex } from "./memory-management-rpc";
import { replacementOptions } from "./memory-manager";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./daemon-rpc", async original => ({ ...await original<object>(), daemonRpc: { request } }));
const sessionId = crypto.randomUUID();
const policy = { sessionId, memoryEnabled: true, memoryAutoGenerate: false, revision: 1, projectionState: "failed" as const };
const row = { id: "m1", updatedAt: 213, createdAt: 105, content: "测试内容", scope: "project" as const, projectPath: "/a", botId: null, pinned: false };
beforeEach(() => request.mockReset());

describe("desktop memory management", () => {
  it("confirms only the chosen revision and the exact group, without sending the other bodies back", async () => {
    const revision = "2".repeat(64);
    const preview = { revision, alternatives: [{ id: "other", revision: 8, pinned: false, content: "private" }] };
    request.mockResolvedValueOnce(preview).mockResolvedValueOnce({ id: row.id, revision: row.updatedAt + 1 });
    expect(await previewConflict(policy, row)).toEqual(preview);
    await keepMemory(policy, row, revision);
    expect(request.mock.calls[1]).toEqual(["memory.v2.resolveConflict", {
      sessionId, requestId: expect.any(String), id: row.id, action: "keep",
      expectedRevision: row.updatedAt, expectedGroupRevision: revision
    }]);
    request.mockResolvedValueOnce({ id: "other", revision: row.updatedAt + 1 });
    await expect(keepMemory(policy, row, revision)).rejects.toThrow();
    request.mockResolvedValueOnce({ revision, alternatives: [...preview.alternatives, ...preview.alternatives] });
    await expect(previewConflict(policy, row)).rejects.toThrow();
  });

  it("only loads authorized records for the negotiated session, even when the file projection failed", async () => {
    request.mockResolvedValueOnce(policy).mockResolvedValueOnce([row]);
    expect(await loadManagedMemories()).toEqual({ policy, list: [row] });
    expect(request.mock.calls).toEqual([["memory.v2.policy", { op: "get" }], ["memory.list", { sessionId }]]);
  });

  it("keeps bodies out of startup and pages a search using the last confirmed revision", async () => {
    const supported = { ...policy, paging: true };
    request.mockResolvedValueOnce(supported);
    expect(await loadManagedMemories()).toEqual({ policy: supported, list: [] });
    expect(request).toHaveBeenCalledTimes(1);
    const record = { ...row, source: "manual", sourceSessionId: null, sourceTaskId: null };
    const next = { id: row.id, revision: row.updatedAt };
    const page = { total: 20, matches: 2, conflicts: 0, records: [record], next };
    request.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, records: [{ ...record, id: "m2" }], next: undefined });
    const filters = { query: "  测试 ", projectPath: "/a" };
    const first = await readMemoryPage(sessionId, filters);
    const last = await readMemoryPage(sessionId, filters, first);
    expect(last.records.map(row => row.id)).toEqual(["m1", "m2"]);
    expect(request).toHaveBeenLastCalledWith("memory.v2.search", { sessionId, query: "测试", projectPath: "/a", limit: 30, after: next });
    request.mockResolvedValueOnce({ ...page, next: undefined });
    await expect(readMemoryPage(sessionId, filters, first)).rejects.toThrow();
    request.mockResolvedValueOnce({ ...page, next: { ...next, id: "bad" } });
    await expect(readMemoryPage(sessionId, {})).rejects.toThrow();
  });

  it("rejects replacement lookups that drifted in project, identity of the row, or revision", async () => {
    const record = { ...row, source: "manual", sourceSessionId: null, sourceTaskId: null };
    request.mockResolvedValueOnce(record);
    expect(await readMemoryReference(sessionId, "/a", row)).toEqual(record);
    for (const change of [{ updatedAt: 1000 }, { id: "m2" }, { projectPath: "/b" }]) {
      request.mockResolvedValueOnce({ ...record, ...change });
      await expect(readMemoryReference(sessionId, "/a", row)).rejects.toThrow();
    }
    expect(request).toHaveBeenLastCalledWith("memory.v2.get", { sessionId, id: row.id, revision: row.updatedAt });
  });

  it("does not fall back from an inaccessible or malformed policy to a legacy list", async () => {
    request.mockRejectedValueOnce(new Error("access denied")).mockResolvedValueOnce({});
    await expect(loadManagedMemories()).rejects.toThrow("access denied");
    await expect(loadManagedMemories()).rejects.toThrow();
    expect(request.mock.calls.map(args => args[0])).toEqual(["memory.v2.policy", "memory.v2.policy"]);
  });

  it("uses V1 only when unsupported, and requires an actual delete receipt", async () => {
    request.mockRejectedValueOnce(new Error("Method not found: memory.v2.policy")).mockResolvedValueOnce([row]);
    expect(await loadManagedMemories()).toEqual({ policy: undefined, list: [row] });
    request.mockResolvedValueOnce({ deleted: false }).mockResolvedValueOnce({ deleted: true });
    await expect(removeManagedMemory(undefined, row.id, row.updatedAt)).rejects.toThrow();
    await expect(removeManagedMemory(policy, row.id, row.updatedAt)).rejects.toThrow();
    expect(request).toHaveBeenLastCalledWith("memory.v2.delete", {
      sessionId, requestId: expect.any(String), expectedRevision: row.updatedAt, id: row.id
    });
  });

  it("does not infer global scope or allow a different record to acknowledge the edit", async () => {
    await expect(createManagedMemory(policy, "项目约定", "global")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ id: row.id, revision: row.updatedAt });
    await createManagedMemory(policy, "项目约定", "global", undefined, undefined, { confirmedGlobal: true });
    expect(request).toHaveBeenCalledWith("memory.v2.create", expect.objectContaining({
      scope: { kind: "global", confirmCrossProject: true }, sessionId, content: "项目约定"
    }));
    request.mockResolvedValueOnce({ id: "another", revision: 214 });
    await expect(updateManagedMemory(policy, row.id, { pinned: true }, row.updatedAt)).rejects.toThrow();
  });

  it("sends the original revision, keeps the entire text and never retries a failed V2 write using V1", async () => {
    const content = "复".repeat(4_000);
    request.mockResolvedValueOnce({ id: row.id, revision: 215 }).mockRejectedValueOnce(new Error("stale"));
    await updateManagedMemory(policy, row.id, { content }, row.updatedAt);
    await expect(updateManagedMemory(policy, row.id, { status: "disabled" }, row.updatedAt)).rejects.toThrow("stale");
    const target = { expectedRevision: row.updatedAt, sessionId, id: row.id, requestId: expect.any(String) };
    expect(request.mock.calls).toEqual([
      ["memory.v2.update", { ...target, content }],
      ["memory.v2.setStatus", { ...target, status: "disabled" }]
    ]);
    expect(request.mock.calls[0][1].requestId).not.toEqual(request.mock.calls[1][1].requestId);
  });

  it("submits one clear for the exact project and preflight, preserving a stale error without retry", async () => {
    const preview = { count: 2, revision: "b".repeat(64) };
    request.mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error("changed"));
    const result = await previewManagedClear(policy, "/a");
    expect(result).toEqual(preview);
    await expect(clearManagedMemories(policy, result.revision, "/a")).rejects.toThrow("changed");
    expect(request.mock.calls).toEqual([
      ["memory.v2.clear", { action: "preview", projectPath: "/a", sessionId }],
      ["memory.v2.clear", { action: "confirm", projectPath: "/a", expectedRevision: preview.revision, sessionId, requestId: expect.any(String) }]
    ]);
  });

  it("does not offer inactive, expired or stale records as replacement targets", () => {
    expect(replacementOptions([row, { ...row, state: "disabled" }, { ...row, state: "stale" },
      { ...row, validUntil: Date.now() - 1 }], "/a")).toEqual([row]);
  });

  it("loads and clears memory usage audit logs and queries/rebuilds local indexes", async () => {
    const usage = {
      total: 1,
      entries: [{
        id: "memu_1", memoryId: "m1", memoryRevision: 213, threadKind: "chat" as const, threadId: "cs_1",
        action: "recalled" as const, scope: "project" as const, category: "workflow" as const,
        preview: "测试内容", createdAt: 1000
      }]
    };
    const indexStatus = {
      lexicalVersion: 3, totalActive: 5, lexicalIndexed: 5, pendingLexical: 0,
      semanticMode: "local" as const, semanticIndexed: 5, modelVersion: "blink-v1:test"
    };
    request
      .mockResolvedValueOnce(usage)
      .mockResolvedValueOnce({ cleared: 1 })
      .mockResolvedValueOnce(indexStatus)
      .mockResolvedValueOnce({ rebuilt: true, lexicalIndexed: 5, semanticQueued: true });

    expect(await loadMemoryUsage(sessionId, { threadKind: "chat", threadId: "cs_1", limit: 10 })).toEqual(usage);
    expect(await clearMemoryUsageLog(policy, { threadKind: "chat", threadId: "cs_1" })).toEqual({ cleared: 1 });
    expect(await loadMemoryIndexStatus(sessionId)).toEqual(indexStatus);
    expect(await rebuildMemoryIndex(policy, true)).toEqual({ rebuilt: true, lexicalIndexed: 5, semanticQueued: true });
    expect(request.mock.calls.map(c => c[0])).toEqual([
      "memory.v2.usage", "memory.v2.usageClear", "memory.v2.indexStatus", "memory.v2.rebuildIndex"
    ]);
  });
});
