import { describe, expect, it, vi } from "vitest";
import { ContextBudgetError, measureContextRequest } from "../context/compaction.js";
import { fitContextSources, type ContextSource } from "../context/sources.js";
import { HandoffBudgetError } from "../context/handoff-budget.js";
import { prepareContextStep } from "../context/step-budget.js";
import { TurnTiming } from "../context/turn-timing.js";

const policy = { kind: "project-policy", text: "项目规则：原样保留，禁止部署" } as const;
const pinned = { kind: "skill", pinned: true, index: "演示（已固定，本步未载入全文）", full: "完整正文" + "技".repeat(6000) } as const;
const sources = [policy, { kind: "memory", text: "已确认的私有资料" }, pinned] as const;
function request(contextWindow = 8192, contextSources: readonly ContextSource[] = sources) {
  return { contextWindow, contextSources, system: "审批不可跳过", toolsDescription: [{ name: "skill_host_read" }],
    messages: [{ role: "user", content: "<ocira-memory-data>这是用户原文</ocira-memory-data>" }],
    summarize: vi.fn(async () => "不应触发") };
}

describe("按真实路由装配来源", () => {
  it("8K 降为索引，较大路由恢复完整正文；保留仿冒标签的用户原文，计数不含正文", async () => {
    const timing = new TurnTiming();
    const input = request();
    const small = await timing.run(() => prepareContextStep(input));
    expect(small.system).toContain(policy.text);
    expect(small.system).toContain(pinned.index);
    expect(small.system).not.toContain("完整正文");
    expect(small.messages).toEqual(input.messages);
    expect(small.estimatedTokens).toBe(measureContextRequest(small.system, input.toolsDescription, small.messages).estimatedTokens);
    expect(small.estimatedTokens).toBeLessThan(6554);
    expect(input.summarize).not.toHaveBeenCalled();
    const stats = timing.snapshot();
    expect(stats).toMatchObject({ contextPolicyBlocks: 1, contextMemoryBlocks: 1, contextSkillBodies: 0,
      contextSkillDeferred: 1, contextSkillIndexesOmitted: 0 });
    expect(Object.values(stats).every(n => typeof n === "number")).toBe(true);
    const large = await prepareContextStep(request(64_000));
    expect(large.system).toContain(pinned.full);
    expect(large.system).not.toContain(pinned.index);
    expect(large.counts).toMatchObject({ contextSkillBodies: 1, contextSkillDeferred: 0 });
  });

  it("目录不挤占必选交接，禁用读取的步骤不假装可以按需加载", async () => {
    const many = Array.from({ length: 600 }, (_, i) =>
      ({ kind: "skill", index: "技能#" + i + "说明".repeat(40), pinned: false }) as const);
    const input = request(8192, [policy, ...many]);
    const groupHandoff = { core: "不可省略的交接", historyLength: 0 };
    const result = await prepareContextStep({ ...input, groupHandoff });
    expect(result.system).toContain(policy.text);
    expect(result.system).toContain(groupHandoff.core);
    expect(result.system).toContain("技能#0");
    expect(result.system).not.toContain("技能#599");
    expect(result.counts.contextSkillIndexesOmitted).toBe(600 - result.system.split("技能#").length + 1);
    const noTool = await prepareContextStep({ ...input, toolsDescription: [] });
    expect(noTool.counts.contextSkillIndexesOmitted).toBe(600);
    expect(noTool.system).not.toContain("skill_host_read");
  });

  it("必选规则过大时不截断、不发摘要；保留可换路由的交接错误类型", async () => {
    const req = request(8192, [{ kind: "project-policy", text: "不泄漏的规则".repeat(1200) }]);
    await expect(prepareContextStep(req)).rejects.toThrow(/项目规则/);
    await expect(prepareContextStep(req)).rejects.not.toThrow(/不泄漏的规则/);
    await expect(prepareContextStep({ ...req, groupHandoff: { core: "handoff" } })).rejects.toBeInstanceOf(HandoffBudgetError);
    expect(req.summarize).not.toHaveBeenCalled();
    await expect(prepareContextStep({ ...request(), maxSystemChars: 12 })).rejects.toBeInstanceOf(ContextBudgetError);
  });

  it("Provider 字符上限、CLI 字节上限、未知窗口和超大可选项均不会误报已注入", async () => {
    const input = request(0, [policy, { kind: "memory", text: "太大".repeat(5000) },
      { kind: "bot-skill", text: "Bot操作说明" }, pinned]);
    const result = await prepareContextStep({ ...input, maxSystemChars: 50 });
    expect(result.counts).toMatchObject({ contextMemoryOmitted: 1, contextSkillBodies: 1,
      contextSkillDeferred: 1, contextSkillIndexesOmitted: 1 });
    expect(result.system).toContain("Bot操作说明");
    expect(result.system.length).toBeLessThanOrEqual(50);
    expect(fitContextSources({ sources: [{kind: "memory", text: "汉".repeat(10)}],
      system: "role", messages: [], tools: [], window: 8192, maxPromptBytes: 20 }).counts.contextMemoryOmitted).toBe(1);
  });
});
