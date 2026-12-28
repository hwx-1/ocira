import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatMemorySummaryInsight, type MemorySummaryInsight, type SummaryCandidate } from "@myagent/protocol-sdk";
import { RpcError } from "./daemon-rpc";
import { decideMemoryCandidate, isMemoryMethodUnsupported, listMemoryCandidates, readThreadMemory, updateThreadMemory } from "./memory-review-rpc";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./daemon-rpc", async importOriginal => ({ ...await importOriginal<object>(), daemonRpc: { request } }));

const sessionId = crypto.randomUUID();
const candidate = {
  id: "proposal", revision: 1, scope: "project" as const, projectPath: "/repo", content: "Use pnpm test.",
  sourceTaskId: "task_demo", sourceRound: 1, evidence: { kind: "verification-command" as const, check: "pnpm test" }, createdAt: 12
};
beforeEach(() => request.mockReset());

describe("desktop-side memory RPC", () => {
  it("accepts only evidence-bearing project rows and drops private wire metadata", async () => {
    request.mockResolvedValueOnce([{ ...candidate, transcript: "private", botId: "private" }, { ...candidate, scope: "global" },
      { ...candidate, evidence: { kind: "model-claim" } }, { ...candidate, sourceRound: 0 }]);
    expect(await listMemoryCandidates()).toEqual([candidate]);
    expect(request).toHaveBeenCalledWith("memory.candidates.list");
  });
  it("approves edited text with its revision and trusts only a confirmed same-project result", async () => {
    request.mockResolvedValueOnce({ id: "memory", scope: "project", projectPath: "/repo" });
    expect(await decideMemoryCandidate(candidate, { content: "  approved edit  " }, sessionId)).toBe(true);
    expect(request).toHaveBeenCalledWith("memory.v2.review", { action: "approve", sessionId, requestId: expect.any(String), candidateId: "proposal", expectedRevision: 1, content: "approved edit" });
    request.mockResolvedValueOnce({ id: "memory", scope: "project", projectPath: "/other" });
    expect(await decideMemoryCandidate(candidate, { content: "change" }, sessionId)).toBe(false);
  });
  it("preserves an oversized or edited original when connected to a legacy engine", async () => {
    const long = { ...candidate, content: "a".repeat(501) };
    for (const content of [long.content, long.content.slice(0, 500), "new"]) {
      expect(await decideMemoryCandidate(long, { content })).toBe(false);
    }
    expect(await decideMemoryCandidate(candidate, { content: "edit" })).toBe(false);
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ id: "mem_x", scope: "project", projectPath: "/repo" });
    expect(await decideMemoryCandidate(long, { content: long.content }, sessionId)).toBe(true);
    expect(request).toHaveBeenCalledWith("memory.v2.review", expect.objectContaining({ sessionId, content: long.content }));
  });
  it("does not overwrite a stale decision or resend an oversized draft", async () => {
    request.mockRejectedValueOnce(new Error("stale"));
    await expect(decideMemoryCandidate(candidate, "reject")).rejects.toThrow("stale");
    expect(await decideMemoryCandidate(candidate, { content: "x".repeat(4001) })).toBe(false);
    expect(request.mock.calls).toEqual([["memory.candidates.reject", { candidateId: "proposal", expectedRevision: 1 }]]);
  });
  it("uses precise thread keys and ignores a reply for another conversation", async () => {
    const target = { kind: "chat" as const, id: "cs_1" };
    const controls = { ...target, read: false, contribute: true, effectiveRead: false, effectiveContribute: false, contributionMode: "explicit" };
    request.mockResolvedValueOnce({ ...controls, id: "cs_elsewhere" }).mockResolvedValueOnce(controls);
    await expect(readThreadMemory(target)).rejects.toThrow("Invalid memory controls response");
    expect(await updateThreadMemory(target, { read: false })).toEqual(controls);
    expect(request.mock.calls).toEqual([["memory.thread.get", target], ["memory.thread.update", { ...target, read: false }]]);
  });
  it("gracefully marks an old daemon as unsupported, not transient network errors", () => {
    expect(isMemoryMethodUnsupported(new RpcError(-32601, "Unknown request"))).toBe(true);
    expect(isMemoryMethodUnsupported(new RpcError(-32000, "Method not found"))).toBe(true);
    expect(isMemoryMethodUnsupported(new RpcError(-32000, "connection lost"))).toBe(false);
  });
});

describe("cross-session summary evidence and consent", () => {
  it("keeps only distinct typed local source references and no extra source prose", async () => {
    const sources = [{ kind: "task", id: "task_111", turn: 3, completedAt: 1000 },
      { kind: "chat", id: "cs_123", turn: 92, completedAt: 2000 }];
    const row = { id: "mems_" + "a".repeat(36), revision: 1, scope: "project", projectPath: "/repo",
      content: "Multiple conversations prefer pnpm.", evidence: { kind: "session-summary", sources }, createdAt: 3000 };
    const withSources = (values: unknown[]) => ({ ...row, evidence: { ...row.evidence, sources: values } });
    request.mockResolvedValueOnce([withSources(sources.map(s => ({ ...s, input: "secret", transcript: "secret" }))),
      withSources([sources[0], sources[0]]), withSources([sources[1]]),
      withSources([sources[0], { ...sources[1], kind: "group" }]), withSources([sources[0], { ...sources[1], turn: 0 }])]);
    expect(await listMemoryCandidates()).toEqual([row]);
  });
  it("requires a matching project and confirmed opt-in even when talking to old daemons", async () => {
    const { requestMemorySummaries } = await import("./memory-review-rpc");
    const row = { projectPath: "/repo", enabled: true, memoryEnabled: true, optedIn: 2, idle: 2, pending: 1, lastScan: 100 };
    request.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, projectPath: "/different" })
      .mockResolvedValueOnce({ ...row, enabled: false });
    await expect(requestMemorySummaries("/repo", true)).resolves.toEqual(row);
    await expect(requestMemorySummaries("/repo", "run")).rejects.toThrow();
    await expect(requestMemorySummaries("/repo", true)).rejects.toThrow();
    expect(request.mock.calls[0]).toEqual(["memory.summaries.set", { projectPath: "/repo", enabled: true }]);
    const target = { kind: "task" as const, id: "task_123" };
    request.mockResolvedValueOnce({ ...target, read: true, contribute: true, effectiveRead: true, effectiveContribute: true,
      contributionMode: "candidate" });
    await expect(updateThreadMemory(target, { summarize: true })).rejects.toThrow();
  });
});

describe("bounded project insight candidates", () => {
  const first = { kind: "task" as const, id: "task_a", turn: 5, completedAt: 1000 };
  const second = { kind: "task" as const, id: "task_b", turn: 9, completedAt: 2000 };
  const chat = { ...second, kind: "chat" as const, id: "cs_choice" };
  const decision = { kind: "decision", topic: "依赖管理", choice: "pnpm", rationale: "节省磁盘空间" } as const;
  const exclusion = { kind: "ruled-out", topic: "测试工具", choice: "Jest", reason: "与现有配置不兼容" } as const;
  const verification = { kind: "verification", check: "pnpm run typecheck", purpose: "类型检查" } as const;
  const summary = (insight: MemorySummaryInsight): SummaryCandidate => ({
    id: "mems_" + "b".repeat(36), revision: 1, scope: "project", projectPath: "/repo", createdAt: 3000,
    content: formatMemorySummaryInsight(insight),
    evidence: { kind: "session-summary", sources: [first, insight.kind === "verification" ? second : chat], insight }
  });
  it("strips conflict metadata, accepts opaque revisions and never resends references on keep-both approval", async () => {
    const row = { ...summary(decision), revision: 2 ** 47 + 19 };
    const refs = Array.from({ length: 4 }, (_, i) => ({ id: "mem_" + i, updatedAt: 1000 + i }));
    request.mockResolvedValueOnce([{ ...row, evidence: { ...row.evidence,
      conflicts: refs.map(ref => ({ ...ref, content: "private", projectPath: "/elsewhere" })) } }]);
    const [item] = await listMemoryCandidates();
    expect(item).toEqual({ ...row, evidence: { ...row.evidence, conflicts: refs } });
    request.mockResolvedValueOnce({ id: "mem_saved", scope: "project", projectPath: row.projectPath });
    expect(await decideMemoryCandidate(item, { content: item.content })).toBe(true);
    expect(request.mock.calls[1]).toEqual(["memory.candidates.approve", {
      candidateId: row.id, expectedRevision: row.revision, content: row.content
    }]);
  });
  it("never silently converts malformed conflicts into conflict-free approval", async () => {
    const row = summary(exclusion);
    const ref = { id: "mem_existing", updatedAt: 12 };
    const withConflicts = (conflicts: unknown, item = row) => ({ ...item, evidence: { ...item.evidence, conflicts } });
    request.mockResolvedValueOnce([withConflicts(null), withConflicts(ref), withConflicts([ref, ref]),
      withConflicts([{ ...ref, id: "cs_other" }]), withConflicts([{ ...ref, updatedAt: 0 }]),
      withConflicts([{ ...ref, updatedAt: 1.2 }]), withConflicts([{ ...ref, id: "mem_" + "x".repeat(125) }]),
      withConflicts(Array.from({ length: 5 }, (_, i) => ({ ...ref, id: "mem_" + i }))),
      withConflicts([ref], summary(verification)), withConflicts([ref], { ...row, evidence: { ...row.evidence, insight: undefined } }),
      { ...candidate, evidence: { ...candidate.evidence, conflicts: [ref] } }]);
    expect(await listMemoryCandidates()).toEqual([]);
  });
  it.each([decision, exclusion, verification])("keeps canonical $kind evidence, never resends sources or original prose", async insight => {
    const row = summary(insight);
    request.mockResolvedValueOnce([{ ...row, rawPrompt: "private", evidence: { ...row.evidence, transcript: "private",
      sources: row.evidence.sources.map(ref => ({ ...ref, output: "private" })) } }]);
    const [item] = await listMemoryCandidates();
    expect(item).toEqual(row);
    request.mockResolvedValueOnce({ id: "mem_test", scope: "project", projectPath: row.projectPath });
    expect(await decideMemoryCandidate(item, { content: "  edited  " }, sessionId)).toBe(true);
    expect(request.mock.calls[1]).toEqual(["memory.v2.review",
      { action: "approve", sessionId, requestId: expect.any(String), candidateId: row.id, expectedRevision: 1, content: "edited" }]);
  });
  it("does not downgrade unknown or mismatched evidence to a generic preference", async () => {
    const row = summary(decision);
    const withInsight = (insight: unknown) => ({ ...row, evidence: { ...row.evidence, insight } });
    request.mockResolvedValueOnce([
      withInsight(null), withInsight({ ...decision, kind: "guessed" }), withInsight({ ...decision, transcript: "private" }),
      withInsight({ ...decision, choice: "Jest" }), withInsight({ ...decision, rationale: "private" }),
      withInsight({ ...decision, topic: "__proto__" }), withInsight(exclusion), { ...row, content: "private" },
      { ...row, evidence: { ...row.evidence, sources: [first, { ...chat, completedAt: Number.MAX_SAFE_INTEGER }] } }
    ]);
    expect(await listMemoryCandidates()).toEqual([]);
  });
  it("does not show a command as verified with only a chat, one task, a made-up purpose or an unknown command", async () => {
    const row = summary(verification);
    const withEvidence = (patch: object) => ({ ...row, evidence: { ...row.evidence, ...patch } });
    request.mockResolvedValueOnce([
      withEvidence({ sources: [first, chat] }), withEvidence({ sources: [first, { ...first, turn: 7 }] }),
      withEvidence({ insight: { ...verification, purpose: "构建检查" } }),
      withEvidence({ insight: { ...verification, check: "pnpm run typecheck && echo unexpected" } }),
      { ...candidate, evidence: { ...candidate.evidence, check: "unknown" } }
    ]);
    expect(await listMemoryCandidates()).toEqual([]);
  });
});

describe("single-source summaries and explicit replacement", () => {
  const ref = { kind: "chat" as const, id: "cs_owner", turn: 32, completedAt: 1000 };
  const incident = { kind: "incident", topic: "对话上下文", symptom: "8K 首轮报错", cause: "工具定义过大", remedy: "按需加载工具" } as const;
  const confirmed = { kind: "decision", topic: "消息更新", choice: "WebSocket", rationale: "减少重复请求", confirmed: true } as const;
  const single = (insight: MemorySummaryInsight) => ({
    id: "mems_" + "c".repeat(36), revision: 1, scope: "project", projectPath: "/repo", createdAt: 2000,
    content: formatMemorySummaryInsight(insight), evidence: { kind: "session-summary", sources: [ref], insight }
  });
  it("only accepts canonical incident and confirmed choice evidence from a single source", async () => {
    const row = single(incident);
    const received = (insight: unknown) => ({ ...row, evidence: { ...row.evidence, insight } });
    request.mockResolvedValueOnce([row, single(confirmed),
      single({ kind: "decision", topic: "消息更新", choice: "WebSocket", rationale: "减少重复请求" }),
      single({ kind: "ruled-out", topic: "测试工具", choice: "Jest", reason: "测试不稳定" }),
      received({ ...incident, transcript: "private" }), received({ ...incident, cause: "private" }),
      received(undefined), { ...row, content: "unreviewed" },
      { ...row, evidence: { ...row.evidence, sources: [] } }]);
    expect(await listMemoryCandidates()).toEqual([row, single(confirmed)]);
  });
  it("sends the selected replacement id and timestamp only in a single approval; never spills source or target text", async () => {
    const replacement = { id: "mem_a", updatedAt: 11, content: "private", projectPath: "/repo" };
    request.mockResolvedValueOnce({ id: "mem_b", scope: "project", projectPath: "/repo" });
    expect(await decideMemoryCandidate(candidate, { content: " new ", replacement }, sessionId)).toBe(true);
    expect(request.mock.calls).toEqual([["memory.v2.review", {
      action: "approve", sessionId, requestId: expect.any(String), candidateId: candidate.id, expectedRevision: candidate.revision, content: "new", supersedesId: "mem_a", supersedesUpdatedAt: 11
    }]]);
    for (const invalid of [{ id: "", updatedAt: 17 }, { id: "mem_a", updatedAt: 0 }, { id: "x".repeat(129), updatedAt: 1 }]) {
      expect(await decideMemoryCandidate(candidate, { content: "new", replacement: invalid }, sessionId)).toBe(false);
    }
    expect(request).toHaveBeenCalledTimes(1);
    request.mockRejectedValueOnce(new Error("old engine"));
    await expect(decideMemoryCandidate(candidate, { content: "new", replacement }, sessionId)).rejects.toThrow("old engine");
    expect(request).toHaveBeenCalledTimes(2);
  });
});
