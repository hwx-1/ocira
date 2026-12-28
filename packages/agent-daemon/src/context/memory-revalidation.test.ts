import path from "node:path";
import { expect, it } from "vitest";
import { daemonDb } from "../db/sqlite.js";
import { buildScopedMemorySources } from "../system/memory-context.js";
import { prepareContextStep } from "./step-budget.js";
import { currentWirePrompt } from "../model-pool/retrying-model.js";
import { estimateContextTokens } from "./measurement.js";
import { fitContextSources, type ContextSource } from "./sources.js";
import { renderMemoryBlocks } from "./memory-block.js";

const projectPath = path.resolve("revalidate");
const save = (id: string, content: string) => daemonDb.addMemory({ id, scope: "project", projectPath, content, pinned: true });
const request = (contextSources: ContextSource[]) => prepareContextStep({
  contextSources, system: "mandatory", contextWindow: 8192,
  messages: [{ role: "user", content: "query" }], summarize: async () => "summary"
});

it("omits deleted or edited records during compaction and preserves an independent record and AGENTS.md", async () => {
  const a = save("a", "A_ACCOUNT_FORGET");
  const b = save("b", "B_ACCOUNT_KEEP");
  const policy = save("rule", "项目规则：RULE_TO_FORGET");
  const edited = save("updated", "STALE_REVISION");
  try {
    const sources: ContextSource[] = [...buildScopedMemorySources(projectPath, undefined, "query"),
      { kind: "project-policy", origin: "agents", text: "INDEPENDENT_GUIDANCE" }];
    const admitted = await request(sources);
    expect(admitted.system).toContain(a.content);
    expect(admitted.system).toContain(policy.content);
    const pending = request(sources);
    daemonDb.deleteMemory(a.id);
    daemonDb.deleteMemory(policy.id);
    daemonDb.updateMemory(edited.id, "NEW_REVISION");
    const wire = [{ role: "system" as const, content: admitted.system }, { role: "user" as const,
      content: [{ type: "text" as const, text: "query" }] }];
    const retry = currentWirePrompt(wire, admitted);
    expect(retry[1]).toBe(wire[1]);
    expect(() => currentWirePrompt(wire.slice(1), admitted)).toThrow(/无法安全更新/);
    for (const sent of [await pending, await request(sources), { system: retry[0].content }]) {
      expect(sent.system).toContain(b.content);
      expect(sent.system).toContain("INDEPENDENT_GUIDANCE");
      expect(sent.system).not.toMatch(/A_ACCOUNT_FORGET|RULE_TO_FORGET|STALE_REVISION|NEW_REVISION/);
    }
  } finally {
    for (const { id } of [a, b, policy, edited]) daemonDb.deleteMemory(id);
  }
});

it.each([[8192,384,4], [16384,768,6], [32768,1536,8], [65536,2048,10], [131072,3072,12]])(
  "charges the entire envelope and limits records for a %i window", (window, tokens, count) => {
    for (const width of [2, 140, 2000]) {
      const sources = (["project", "bot", "global"] as const).map((scope): ContextSource => {
        const block = { scope, records: Array.from({ length: 8 }, (_, i) => JSON.stringify(scope + i + "记".repeat(width))) };
        return { kind: "memory", block, text: renderMemoryBlocks([block]) };
      });
      const base = { window, sources, system: "", messages: [], tools: [] };
      const { system } = fitContextSources(base);
      expect(estimateContextTokens(system) + 3).toBeLessThanOrEqual(tokens);
      const sent = system.match(/<ocira-memory-data>(.+)<\/ocira-memory-data>/u);
      const records = sent ? Object.values<string[]>(JSON.parse(sent[1])).flat() : [];
      expect(records.length).toBeLessThanOrEqual(count);
      if (width === 2) expect(records).toHaveLength(count);
      for (const record of records) expect(record.endsWith("记".repeat(width))).toBe(true);
      expect(fitContextSources({ ...base, estimatedTokens: window }).system).toBe("");
    }
  }
);

it("invalidates the old selection on a conflicting explicit save and permits a new query only after resolution", async () => {
  const root = path.resolve("explicit-conflict");
  const rows = () => daemonDb.listMemories(root).filter(row => row.projectPath === root);
  const sources = () => buildScopedMemorySources(root, undefined, "pnpm npm 依赖管理");
  const old = "本项目统一使用 pnpm 管理依赖。";
  const next = "本项目统一使用 npm 管理依赖。";
  try {
    daemonDb.addMemory({ id: "choice_a", scope: "project", projectPath: root, content: old, pinned: true });
    const before = sources();
    expect((await request(before)).system).toContain(old);
    expect(daemonDb.addAutomaticMemories({ scope: "project", projectPath: root,
      contents: [next], sourceSessionId: "local-chat" })).toBe(1);
    expect(rows().map(r => r.provenance?.conflict?.state)).toEqual(["unresolved", "unresolved"]);
    expect((await request(before)).system).not.toMatch(/pnpm|npm/);
    expect((await request(sources())).system).not.toMatch(/pnpm|npm/);
    const peer = rows().find(row => row.content === next)!;
    daemonDb.updateMemory(peer.id, { state: "disabled" });
    expect((await request(before)).system).not.toContain(old);
    expect((await request(sources())).system).toContain(old);
    daemonDb.updateMemory(peer.id, { content: "前端统一使用 npm 管理依赖。", state: "active" });
    expect(rows().some(r => r.provenance?.conflict)).toBe(false);
    daemonDb.updateMemory(peer.id, next);
    expect(rows().every(r => r.provenance?.conflict)).toBe(true);
  } finally {
    for (const row of rows()) daemonDb.deleteMemory(row.id);
  }
});

it("removes expired and disabled records from both retrieval and already prepared requests", async () => {
  const stale = save("valid-for-a-moment", "STALE_ON_TIMEOUT");
  const disabled = save("disable", "NO_RECALL_DISABLED");
  const keep = save("still-valid", "VALID_PIN_KEPT");
  try {
    const prepared = buildScopedMemorySources(projectPath, undefined, "query");
    daemonDb.updateMemory(stale.id, { validUntil: Date.now() - 1 });
    daemonDb.updateMemory(disabled.id, { state: "disabled" });
    for (const sources of [prepared, buildScopedMemorySources(projectPath, undefined, "query")]) {
      const { system } = await request(sources);
      expect(system).not.toMatch(/STALE_ON_TIMEOUT|NO_RECALL_DISABLED/);
      expect(system).toContain(keep.content);
    }
    expect(daemonDb.getMemory(stale.id)?.state).toBe("stale");
    expect(() => daemonDb.updateMemory(stale.id, { state: "active" })).toThrow(/过期|到期/);
    daemonDb.updateMemory(stale.id, { validUntil: null });
    expect(daemonDb.getMemory(stale.id)?.state).toBe("stale");
    daemonDb.updateMemory(stale.id, { state: "active" });
    expect((await request(buildScopedMemorySources(projectPath))).system).toContain(stale.content);
  } finally {
    for (const row of [stale, disabled, keep]) daemonDb.deleteMemory(row.id);
  }
});

it("retains a complete long fact for a large route while omitting it on a short route and after deletion", async () => {
  const content = "LONG_WIRE_BEGIN " + "订单退款".repeat(270) + " LONG_WIRE_END";
  const record = save("wire-long", content);
  try {
    const sources = buildScopedMemorySources(projectPath, undefined, "LONG_WIRE_BEGIN");
    const fit = async (window: number) => (await prepareContextStep({
      contextWindow: window, contextSources: sources, messages: [{ role: "user", content: "LONG_WIRE_BEGIN" }],
      toolsDescription: [], system: "always", summarize: async () => "summary"
    })).system;
    expect(await fit(8192)).toBe("always");
    const large = await fit(65536);
    expect(large).toContain(content);
    expect(estimateContextTokens(large)).toBeLessThan(2048);
    expect(await fit(8192)).toBe("always");
    daemonDb.deleteMemory(record.id);
    expect(await fit(65536)).toBe("always");
  } finally {
    daemonDb.deleteMemory(record.id);
  }
});
