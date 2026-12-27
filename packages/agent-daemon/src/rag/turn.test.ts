import { expect, it, vi } from "vitest";
import { assertSourcesActive } from "../context/sources.js";
import { createTurnRetrieval } from "./turn.js";

const request = { audience: "private", projectPath: "/project", botId: "bot", query: "parent" } as const;
const readers = () => ({
  memory: vi.fn(() => [{ kind: "memory" as const, text: "evidence" }]),
  skills: vi.fn(() => [{ kind: "skill" as const, pinned: false, index: "catalog" }]),
  canReadMemory: vi.fn(() => true)
});

it("shares one query for Bot files and the catalog, and isolates every claim from private sources", () => {
  const ports = readers();
  const turn = createTurnRetrieval(request, ports);
  expect(ports.skills).not.toHaveBeenCalled();
  const first = turn.assemble();
  const second = turn.assemble();
  expect(first).not.toBe(second);
  expect(ports.memory).toHaveBeenCalledOnce();
  expect(turn.skills()).toBe(turn.skills());
  expect(ports.skills).toHaveBeenCalledOnce();
  expect(ports.skills).toHaveBeenCalledWith("/project", turn.botOptions().search);
  const worker = turn.claim("worker");
  expect(ports.memory).toHaveBeenLastCalledWith("/project", undefined, "worker", { projectOnly: true });
  ports.canReadMemory.mockReturnValue(false);
  expect(turn.claim("another worker")).toEqual([]);
  for (const sources of [first, second, worker]) expect(() => assertSourcesActive(sources)).toThrow(/权限/);
  expect(ports.memory).toHaveBeenCalledTimes(2);
});

it.each(["project", "external"] as const)("blocks private files and skill catalogs in %s work", audience => {
  const ports = readers();
  const turn = createTurnRetrieval({ ...request, audience }, ports);
  expect(turn.skills()).toEqual([]);
  expect(ports.skills).not.toHaveBeenCalled();
  expect(turn.botOptions().includeMemory).toBe(false);
  const sources = turn.assemble([], [{ kind: "memory", text: "private" }]);
  expect(JSON.stringify(sources)).not.toContain("private");
  if (audience === "external") {
    expect(turn.claim("read")).toEqual([]);
    expect(ports.canReadMemory).not.toHaveBeenCalled();
    expect(ports.memory).not.toHaveBeenCalled();
  } else {
    expect(ports.memory).toHaveBeenCalledWith("/project", undefined, "parent", { projectOnly: true });
  }
});

it("keeps project guidance independent of consent while protecting file-only memory", () => {
  const ports = { ...readers(), memory: () => [] };
  const turn = createTurnRetrieval(request, ports);
  const guidance = { kind: "project-policy" as const, origin: "agents" as const, text: "project" };
  const [policy, file] = turn.assemble([guidance], [{ kind: "memory", text: "file" }]);
  ports.canReadMemory.mockReturnValue(false);
  expect(() => assertSourcesActive([policy])).not.toThrow();
  expect(() => assertSourcesActive([file])).toThrow(/权限/);
});
