import { describe, expect, it } from "vitest";
import {
  GROUP_AUTO_DISPATCH_COOLDOWN_MS,
  GROUP_AUTO_DISPATCH_MAX_PER_WINDOW,
  groupGoalKey,
  planDiscussionAutoDispatch
} from "./group-auto-dispatch.js";

const members = [
  { id: "dev", name: "研发", enabled: true, persona: "写代码修 bug" },
  { id: "qa", name: "质检", enabled: true, persona: "端到端核对交付" },
  { id: "paused", name: "休眠", enabled: false }
];

const conclusion = (goal: string, suggested?: string) => [
  "结论：",
  `任务目标：${goal}`,
  "具体工作：实现讨论完成后按结论自动派发任务并补齐检查",
  "交付物：可运行的代码与测试",
  "验收要求：相关单测与类型检查通过",
  ...(suggested ? [`建议执行机器人：${suggested}`] : [])
].join("\n");

const base = {
  sourceMessageId: 101,
  members,
  busyBotIds: new Set<string>(),
  dispatchedSourceIds: new Set<number>(),
  dispatchedGoals: new Set<string>(),
  now: 1_000_000
};

describe("对话结论自动派活判定", () => {
  it("把可执行结论派给结论里点名的成员，并带上完整任务指令", () => {
    const decision = planDiscussionAutoDispatch({
      ...base,
      replies: [{ messageId: 201, botId: "qa", botName: "质检", content: conclusion("修复群聊自动派活", "研发") }]
    });
    expect(decision.kind).toBe("dispatch");
    if (decision.kind !== "dispatch") return;
    expect(decision.botId).toBe("dev");
    expect(decision.plan.goal).toBe("修复群聊自动派活");
    expect(decision.instruction).toContain("任务目标：修复群聊自动派活");
    expect(decision.instruction).toContain("验收要求：相关单测与类型检查通过");
    expect(decision.goalKey).toBe(groupGoalKey("修复群聊自动派活"));
  });

  it("未点名执行人时回落到给出结论的回复者；回复者被占用则没有目标", () => {
    const reply = { messageId: 202, botId: "dev", botName: "研发", content: conclusion("补齐并行派活入口") };
    const picked = planDiscussionAutoDispatch({ ...base, replies: [reply] });
    expect(picked).toMatchObject({ kind: "dispatch", botId: "dev" });

    const busy = planDiscussionAutoDispatch({ ...base, replies: [reply], busyBotIds: new Set(["dev"]) });
    expect(busy).toEqual({ kind: "skip", reason: "no-target" });
  });

  it("点名的成员停用或被占用时，回落到回复者而不是硬派", () => {
    const reply = { messageId: 203, botId: "qa", botName: "质检", content: conclusion("补齐入口", "休眠") };
    expect(planDiscussionAutoDispatch({ ...base, replies: [reply] })).toMatchObject({ kind: "dispatch", botId: "qa" });
    const bothBusy = planDiscussionAutoDispatch({
      ...base,
      replies: [reply],
      busyBotIds: new Set(["qa"])
    });
    expect(bothBusy).toEqual({ kind: "skip", reason: "no-target" });
  });

  it("没有可执行结论时保持安静：普通答复、疑问与暂缓语气都不会派活", () => {
    for (const content of [
      "收到，我先看看这个问题。",
      "结论：任务目标：补齐入口\n具体工作：实现自动派发\n交付物：代码\n验收要求：单测通过\n要不要现在动手？",
      "我们可以先讨论一下，暂不执行。任务目标：补齐入口\n具体工作：实现自动派发\n交付物：代码\n验收要求：单测通过"
    ]) {
      expect(planDiscussionAutoDispatch({
        ...base,
        replies: [{ messageId: 204, botId: "dev", botName: "研发", content }]
      })).toEqual({ kind: "skip", reason: "no-conclusion" });
    }
  });

  it("多条并发回复时以最新一条可执行结论为准，且旧回复无效时不回退", () => {
    const decision = planDiscussionAutoDispatch({
      ...base,
      replies: [
        { messageId: 210, botId: "dev", botName: "研发", content: conclusion("旧结论", "研发") },
        { messageId: 211, botId: "qa", botName: "质检", content: conclusion("新结论", "质检") },
        { messageId: 212, botId: "dev", botName: "研发", content: "补充一句说明，不是结论。" }
      ]
    });
    expect(decision).toMatchObject({ kind: "dispatch", botId: "qa", plan: { goal: "新结论" } });
  });

  it("同一用户消息只派一次；同一结论换条消息也不重复派", () => {
    const reply = { messageId: 220, botId: "dev", botName: "研发", content: conclusion("重复派活") };
    expect(planDiscussionAutoDispatch({
      ...base, replies: [reply], dispatchedSourceIds: new Set([101])
    })).toEqual({ kind: "skip", reason: "duplicate-source" });
    expect(planDiscussionAutoDispatch({
      ...base,
      sourceMessageId: 102,
      replies: [reply],
      dispatchedGoals: new Set([groupGoalKey("  重复派活 ")])
    })).toEqual({ kind: "skip", reason: "duplicate-goal" });
  });

  it("冷却与窗口上限阻止连环自触发", () => {
    const reply = { messageId: 230, botId: "dev", botName: "研发", content: conclusion("下一步任务") };
    expect(planDiscussionAutoDispatch({
      ...base,
      replies: [reply],
      window: { lastDispatchedAt: base.now - (GROUP_AUTO_DISPATCH_COOLDOWN_MS - 1), dispatchedAt: [base.now] }
    })).toEqual({ kind: "skip", reason: "cooldown" });

    const dispatchedAt = Array.from({ length: GROUP_AUTO_DISPATCH_MAX_PER_WINDOW }, () => base.now - 60_000);
    expect(planDiscussionAutoDispatch({
      ...base, replies: [reply], window: { lastDispatchedAt: base.now - 60_000, dispatchedAt }
    })).toEqual({ kind: "skip", reason: "window-cap" });

    // 窗口外的历史派发不再占用额度
    expect(planDiscussionAutoDispatch({
      ...base,
      replies: [reply],
      window: {
        lastDispatchedAt: base.now - 60_000,
        dispatchedAt: [...dispatchedAt.slice(1), base.now - 20 * 60_000]
      }
    })).toMatchObject({ kind: "dispatch", botId: "dev" });
  });

  it("支持 ```dispatch 多成员并行派活与用户明确拍板开工", () => {
    const multiReply = {
      messageId: 240,
      botId: "dev",
      botName: "研发",
      content: [
        "方案已确认，分工如下：",
        "```dispatch",
        JSON.stringify([
          { bot: "研发", goal: "实现自动派活重构", work: "更新 group-auto-dispatch 与 ws-server" },
          { bot: "质检", goal: "补充端到端回归测试", work: "验证多人并行自动派活与幂等防重" }
        ]),
        "```"
      ].join("\n")
    };
    const multi = planDiscussionAutoDispatch({ ...base, replies: [multiReply] });
    expect(multi.kind).toBe("dispatch");
    if (multi.kind !== "dispatch") return;
    expect(multi.items).toHaveLength(2);
    expect(multi.items.map((i) => i.botId)).toEqual(["dev", "qa"]);

    // 用户直接拍板开工时，即使回复没有写「交付物/验收要求」标签也能识别并派活
    const goAhead = planDiscussionAutoDispatch({
      ...base,
      sourceMessageId: 109,
      userContent: "好，按这个方案直接开工吧",
      replies: [{
        messageId: 241,
        botId: "dev",
        botName: "研发",
        content: "收到，我来修改 group-auto-dispatch.ts 并补齐单元测试。"
      }]
    });
    expect(goAhead).toMatchObject({ kind: "dispatch", botId: "dev" });
  });
});
