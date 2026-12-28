import { expect, it, vi } from "vitest";
import { createTurnRetrieval } from "../rag/turn.js";
import { fitContextSources, type ContextSource } from "./sources.js";
import { renderMemoryBlocks, type MemoryBlock } from "./memory-block.js";
import { prepareContextStep } from "./step-budget.js";
import { measureContextRequest } from "./measurement.js";

const blocks: MemoryBlock[] = [
  { scope: "project", records: ['"project-a"', '"project-b-long-description"'], notice: '"conflict"' },
  { scope: "bot", records: ['"bot-a"', '"bot-b"'] },
  { scope: "global", records: ['"global-a"'] }
];
const sources: ContextSource[] = blocks.map(block => ({ kind: "memory", block, text: renderMemoryBlocks([block]) }));
const base = { system: "", sources, messages: [], tools: [], window: 8192 };

it("uses one data envelope with a notice and the highest ranked record from each authorized scope", () => {
  const expected = renderMemoryBlocks(blocks.map(b => ({ ...b, records: b.records.slice(0, 1) })));
  const result = fitContextSources({ ...base, maxSystemChars: expected.length + 2 });
  expect(result.system).toBe(expected);
  expect(result.counts).toMatchObject({ contextMemoryBlocks: 3, contextMemoryOmitted: 0 });
  expect(fitContextSources({ ...base, window: 16384 }).system).toBe(renderMemoryBlocks(blocks));
  expect(measureContextRequest(result.system, [], []).estimatedTokens)
    .toBeLessThan(measureContextRequest(blocks.map(b => renderMemoryBlocks([b])).join("\n\n"), [], []).estimatedTokens);
  expect(blocks[0].records).toHaveLength(2);
});

it("charges UTF-8 bytes for whole records and counts the scopes that really fit", () => {
  const onlyNotice = renderMemoryBlocks([{ ...blocks[0], records: [] }]);
  const bytes = Buffer.byteLength(onlyNotice) + 2;
  expect(fitContextSources({ ...base, maxPromptBytes: bytes })).toMatchObject({
    system: onlyNotice, counts: { contextMemoryBlocks: 1, contextMemoryOmitted: 2 }
  });
  expect(fitContextSources({ ...base, maxPromptBytes: bytes - 1 }).system).toBe("");
});

it("rechecks consent before and after a pending context step without rereading the database", async () => {
  let enabled = true;
  const read = vi.fn(() => [{ kind: "project-policy" as const, text: "saved rule" }, ...sources]);
  const contextSources = createTurnRetrieval({ audience: "private", query: "", projectPath: "/project" },
    { canReadMemory: () => enabled, memory: read }).assemble();
  const request = { contextSources, system: "role", contextWindow: 8192,
    messages: [{ role: "user", content: "input" }], summarize: vi.fn(async () => "summary") };
  const pending = prepareContextStep(request);
  enabled = false;
  await expect(pending).rejects.toThrow(/记忆读取权限/);
  await expect(prepareContextStep(request)).rejects.toThrow(/记忆读取权限/);
  expect(read).toHaveBeenCalledOnce();
  expect(request.summarize).not.toHaveBeenCalled();
});
