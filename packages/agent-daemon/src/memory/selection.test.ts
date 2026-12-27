import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTurnRetrieval } from "../rag/turn.js";
import { selectMemory } from "./selection.js";
import type { MemoryContextCandidate } from "./types.js";

const projectPath = path.resolve("example");
const claim = { audience: "project", botId: "bot", projectPath, query: "test" } as const;

it("checks trust and current consent on each claim before reading any sources", () => {
  const read = vi.fn(() => []);
  const consent = vi.fn(() => true);
  const readers = { canReadMemory: consent, memory: read };
  expect(createTurnRetrieval({ ...claim, audience: "external" }, readers).assemble()).toEqual([]);
  expect(consent).not.toHaveBeenCalled();
  createTurnRetrieval(claim, readers).assemble();
  expect(read).toHaveBeenCalledWith(projectPath, undefined, "test", { projectOnly: true });
  consent.mockReturnValue(false);
  expect(createTurnRetrieval(claim, readers).assemble()).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

it("restricts the lookup and filters out-of-scope rows returned by storage", () => {
  const rule: MemoryContextCandidate = {
    id: "rule", content: "项目规则：提交前必须运行测试", source: "manual", pinned: true,
    scope: "project", projectPath, botId: null, updatedAt: 1
  };
  const candidates = vi.fn((): MemoryContextCandidate[] => [
    rule, { ...rule, id: "other", projectPath: path.resolve("other") },
    { ...rule, id: "global", scope: "global", projectPath: null },
    { ...rule, id: "bot", scope: "bot", projectPath: null, botId: "bot" }
  ]);
  const { required, optional } = selectMemory({ enabled: () => true, candidates }, projectPath, "bot", "test", { projectOnly: true });
  expect(candidates).toHaveBeenCalledWith(projectPath, undefined, { projectOnly: true, query: "test" });
  expect(required).toEqual([rule]);
  expect(optional).toEqual({ project: [], global: [], bot: [] });
});

it("skips storage when memory is disabled or project-only lookup has no root", () => {
  const candidates = vi.fn(() => []);
  selectMemory({ enabled: () => false, candidates }, projectPath, "bot");
  selectMemory({ enabled: () => true, candidates }, undefined, "bot", undefined, { projectOnly: true });
  expect(candidates).not.toHaveBeenCalled();
});
