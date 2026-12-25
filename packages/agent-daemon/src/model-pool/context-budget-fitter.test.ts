import { describe, expect, it } from "vitest";
import { fitCompactedBudget, type CompactionLedgerEntry } from "../context/budget-fitter.js";

const entry = (id: string, argLen: number, resLen: number, pinned = false): CompactionLedgerEntry => ({
  id,
  name: "fs.readFile",
  arguments: "a".repeat(argLen),
  result: "r".repeat(resLen),
  ...(pinned ? { pinned: true } : {})
});

const measure = (messages: string[]) => messages.reduce((sum, item) => sum + item.length, 0);

describe("fitCompactedBudget 分阶段预算适配管线", () => {
  it("Stage 1 预算充足时直接保留完整摘要与台账", () => {
    const res = fitCompactedBudget({
      limit: 500,
      window: 4000,
      summary: "简明摘要",
      ledger: [entry("t1", 20, 30)],
      buildMessages: (s, l) => [s, JSON.stringify(l)],
      measureTokens: measure,
      refitReceipts: () => undefined
    });
    expect(res.stage).toBe("full");
    expect(res.fits).toBe(true);
    expect(res.summary).toBe("简明摘要");
  });

  it("Stage 2 超限时优先裁剪非 pinned 台账并保留 pinned 完整信息", () => {
    const ledger = [entry("p1", 10, 10, true), entry("u1", 400, 400, false)];
    const res = fitCompactedBudget({
      limit: 500,
      window: 4000,
      summary: "摘要",
      ledger,
      buildMessages: (s, l) => [s, JSON.stringify(l)],
      measureTokens: measure,
      refitReceipts: () => undefined
    });
    expect(res.stage).toBe("slim-ledger");
    expect(res.fits).toBe(true);
    expect(res.messages[1]).toContain('"pinned":true');
  });

  it("Stage 4 海量非 pinned 台账与超长摘要时收紧到预算内，且绝不丢弃 pinned 项", () => {
    const ledger = [
      entry("pinned_1", 10, 10, true),
      ...Array.from({ length: 40 }, (_, i) => entry(`u_${i}`, 200, 200, false))
    ];
    const res = fitCompactedBudget({
      limit: 1600,
      window: 4000,
      summary: "长摘要".repeat(400),
      ledger,
      buildMessages: (s, l) => [s, JSON.stringify(l)],
      measureTokens: measure,
      refitReceipts: () => undefined
    });
    expect(res.stage).toBe("bounded-summary-and-ledger");
    expect(res.fits).toBe(true);
    expect(res.messages[1]).toContain("pinned_1");
    expect(res.messages[1]).toContain("u_39");
    expect(res.messages[1]).not.toContain("u_0");
  });
});
