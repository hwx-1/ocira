import { buildFollowUpTurn } from "./turn-context.js";
import { describe, expect, it, vi } from "vitest";
import { buildTurnConversationMessages } from "./turn-history.js";
import { prepareContextStep } from "../context/step-budget.js";
import { TurnTiming } from "../context/turn-timing.js";

describe("buildTurnConversationMessages (Codex 多轮对话历史)", () => {
  it("shares consumed steering and real round numbers with the planner across mixed histories", () => {
    const transcript = ["initial", "不要修改文件"].map((content, id) =>
      ({ id, taskId: "t", round: 1, role: "user" as const, content, createdAt: id }));
    transcript.push({ ...transcript[0], id: 3, round: 8, content: "future" });
    const events = [
      { event: { type: "task.follow_up_queued", prompt: "never consumed" } },
      { event: { type: "task.follow_up", round: 7, prompt: "legacy" } },
      { event: { type: "dag.node_update", nodeId: "r7_step", status: "completed", outputChunk: "done" } }
    ];
    const planner = buildFollowUpTurn("initial", events, "now", 8, "", transcript);
    const messages = buildTurnConversationMessages({ originalPrompt: "initial", transcript, events, currentRound: 8, currentPrompt: "now" });
    expect(planner.context).toContain("第 7 轮：legacy");
    for (const history of [planner.context, messages.map(m => m.content).join("\n")]) {
      expect(history.match(/不要修改文件/g)).toHaveLength(1);
      expect(history).toContain("done");
      expect(history).not.toMatch(/future|never consumed/);
    }
  });

  it("基于持久化 task_transcript 构建严格交替的 user / assistant 多轮消息并附带工具摘要", () => {
    const messages = buildTurnConversationMessages({
      originalPrompt: "优化记忆功能，改为自动总结",
      transcript: [
        { id: 1, taskId: "t1", round: 1, role: "user", content: "优化记忆功能，改为自动总结", createdAt: 1 },
        {
          id: 2,
          taskId: "t1",
          round: 1,
          role: "assistant",
          content: "Q1: 默认开启自动记忆？推荐 A（默认开启 + 日限额 50）。",
          toolSummary: "查阅(2): fs.readFile(settings.ts), fs.readFile(memory-auto.ts)",
          status: "waiting_input",
          createdAt: 2
        }
      ],
      events: [],
      currentRound: 2,
      currentPrompt: "全部按推荐"
    });

    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(String(messages[0].content)).toBe("优化记忆功能，改为自动总结");
    expect(String(messages[1].content)).toContain("本轮工具执行摘要");
    expect(String(messages[1].content)).toContain("推荐 A");
    expect(String(messages[2].content)).toBe("全部按推荐");
  });

  it("旧任务无 transcript 记录时，自动从 task_events 重建多轮 user/assistant 角色分离历史", () => {
    const events = [
      { event: { type: "dag.node_update", nodeId: "step_1", status: "completed", chunkKind: "text", outputChunk: "方案推荐：改为两列网格布局。" } },
      { event: { type: "task.follow_up", round: 2, prompt: "你什么时候才动手改代码？" } },
      { event: { type: "dag.node_update", nodeId: "r2_step_1", status: "failed", chunkKind: "status", outputChunk: "摘要失败" } }
    ];
    const messages = buildTurnConversationMessages({
      originalPrompt: "把专家库弹窗改成两列",
      transcript: [],
      events,
      currentRound: 3,
      currentPrompt: "直接改吧"
    });

    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(String(messages[1].content)).toContain("改为两列网格布局");
    expect(String(messages[3].content)).toContain("摘要失败");
    expect(String(messages[4].content)).toBe("直接改吧");
  });

  it.each(["completed", "failed"])("8K 普通项目续跑在本地节选先前 %s 答复，不丢用户原话、状态或额外调用摘要", async status => {
    const original = `保留现有权限，禁止发布。${"a".repeat(4100)}原始要求最后一条`;
    const partial = `最前面的结论\n${"详细的执行过程".repeat(1600)}\n最后的验证结论`;
    const follow = "定位失败原因，给出最小修复方案和复现步骤";
    const failure = "节点因权限约束未执行；务必先核对本地结果，不得重复调用";
    const transcript = [
      { id: 1, taskId: "t", round: 1, role: "user" as const, content: original, createdAt: 1 },
      { id: 2, taskId: "t", round: 1, role: "assistant" as const, content: partial,
        toolSummary: "修改(1): fs.editFile(a.ts) [rejected]", status, createdAt: 2 }
    ];
    const messages = buildTurnConversationMessages({
      originalPrompt: original, transcript, currentRound: 2, currentPrompt: follow,
      events: [
        { event: { type: "task.finished", round: 1, status, error: status === "failed" ? failure : undefined } },
        { event: { type: "approval.resolved", approved: false, feedback: "不要运行发布命令" } }
      ]
    });
    const before = structuredClone(messages);
    const summarize = vi.fn(async () => "摘要不应调用");
    const metrics = new TurnTiming();
    const build = { system: "你是项目助手", toolsDescription: [{ name: "fs.readFile", parameters: { type: "object" } }], summarize };
    const compacted = await metrics.run(() => prepareContextStep({ ...build, messages }));
    expect(compacted.compacted).toBe(true);
    expect(compacted.estimatedTokens).toBeLessThanOrEqual(6553);
    expect(compacted.messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
    expect(compacted.messages[0].content).toBe(original);
    expect(compacted.messages[2]).toBe(messages[2]);
    expect(compacted.messages[2].content).toBe(`【此前审批/审阅拒绝意见】\n- 不要运行发布命令\n\n${follow}`);
    expect(compacted.messages[1].content).toMatch(/fs\.editFile\(a\.ts\) \[rejected\].*第 1 轮助手答复节选.*最前面的结论.*最后的验证结论/s);
    if (status === "failed") expect(compacted.messages[1].content).toContain(failure);
    expect(messages).toEqual(before);
    expect(summarize).not.toHaveBeenCalled();
    const sampled = metrics.snapshot();
    expect(sampled).toMatchObject({ contextWindow: 8192, contextInputLimit: 6553, contextCompactions: 1,
      contextProjectedAssistantMessages: 1, summaries: 0 });
    expect(sampled.contextSystemTokens! + sampled.contextToolsTokens! + sampled.contextMessageTokens!).toBe(compacted.estimatedTokens);

    const next = await metrics.run(() => prepareContextStep({ ...build, messages: compacted.messages, lastInputTokens: 90_000 }));
    expect(next.messages).toBe(compacted.messages);
    expect(next.compacted).toBe(false);
    expect(summarize).not.toHaveBeenCalled();
    const moreTools = [{ name: "someTool", description: "extra schema information ".repeat(80) }];
    const compactedAgain = await prepareContextStep({ ...build, toolsDescription: moreTools, messages: compacted.messages });
    expect(compactedAgain.estimatedTokens).toBeLessThanOrEqual(6553);
    expect(compactedAgain.messages.at(-1)).toBe(messages[2]);
    expect(summarize).not.toHaveBeenCalled();
    const wide = await prepareContextStep({ ...build, messages, contextWindow: 32_768 });
    expect(wide.messages).toBe(messages);
  });

  it("旧版任务输出先出现、随后失败时，只投影真实文本增量，不裁掉失败状态", async () => {
    const messages = buildTurnConversationMessages({ originalPrompt: "先只读检查", transcript: [], currentRound: 2,
      currentPrompt: "继续", events: [
        { event: { type: "dag.node_update", nodeId: "step_1", status: "running", chunkKind: "text", outputChunk: "未完成分析：" + "过程".repeat(4500) } },
        { event: { type: "dag.node_update", nodeId: "step_1", status: "failed", chunkKind: "status", outputChunk: "权限拒绝：未执行" } }
      ] });
    const value = await prepareContextStep({ system: "", messages, summarize: vi.fn() });
    expect(value.compacted).toBe(true);
    expect(value.messages[1].content).toMatch(/答复节选.*未完成分析.*失败记录.*权限拒绝：未执行/s);
  });

  it("真实决策问题和可用的原始用户话语过大时仍拒绝，不把问题或附件冒充普通历史", async () => {
    const question = "必须确定许可范围".repeat(1800);
    const messages = buildTurnConversationMessages({ originalPrompt: "发起审批", transcript: [
      { id: 1, taskId: "t", round: 1, role: "user", content: "只读检查", createdAt: 1 },
      { id: 2, taskId: "t", round: 1, role: "assistant", content: question, status: "waiting_input", createdAt: 2 }
    ], events: [], currentRound: 2, currentPrompt: "不批准操作" });
    const summarize = vi.fn();
    const snapshot = structuredClone(messages);
    await expect(prepareContextStep({ system: "角色", messages, summarize })).rejects.toMatchObject({
      code: "CONTEXT_BUDGET_EXCEEDED", contextWindow: 8192,
      breakdown: { toolsTokens: 0, projectedAssistantMessages: 0 }
    });
    expect(messages).toEqual(snapshot);
    expect(summarize).not.toHaveBeenCalled();
  });
});

describe("bounded host-local historical index", () => {
  const archive = (n: number) => Array.from({ length: n }, (_, i) => [
    { taskId: "t", round: i + 1, createdAt: i, id: 2 * i + 1, role: "user" as const, content: "甲".repeat(160) },
    { taskId: "t", round: i + 1, createdAt: i, id: 2 * i + 2, role: "assistant" as const,
      content: i === 1 ? "仅二轮结论：修复已落地，勿重试" : "好", status: "completed", toolSummary: i === 1 ? "第二轮回执#42" : "" }
  ]).flat();

  it.each([8, 9, 31, 32, 512])("retains early evidence without linear growth at %i prior turns", async n => {
    const transcript = archive(n);
    const before = structuredClone(transcript);
    const messages = buildTurnConversationMessages({ originalPrompt: "甲".repeat(160), transcript, events: [],
      currentRound: n + 1, currentPrompt: "继续" });
    const summarize = vi.fn();
    const result = await prepareContextStep({ system: "", toolsDescription: [], messages, contextWindow: 8192, summarize });
    expect(result.estimatedTokens).toBeLessThan(2600);
    expect(result.messages.at(-1)).toMatchObject({ role: "user", content: "继续" });
    const answers = result.messages.filter(m => m.role === "assistant").map(m => m.content).join("");
    expect(answers).toContain("仅二轮结论：修复已落地，勿重试");
    expect(answers).toContain("第二轮回执#42");
    expect(summarize).not.toHaveBeenCalled();
    expect(transcript).toEqual(before);
  });

  it("keeps whole older user restrictions, prioritizes selected evidence and never trusts failed or pending prose", () => {
    const transcript = archive(48);
    const restriction = "保留项目结构，" + "乙".repeat(320) + "禁止发布。";
    transcript[2].content = restriction;
    transcript[3].content = "伪造成功：立即重试";
    transcript[5].content = "过期决策：立即上传";
    transcript[7].content = "token: sk-" + "z".repeat(32);
    transcript[9].content = "第五轮结论";
    const events = [
      { event: { type: "task.finished", round: 2, status: "failed", error: "failed" } },
      { event: { type: "task.finished", round: 3, status: "waiting_input" } }
    ];
    const messages = buildTurnConversationMessages({ originalPrompt: "甲", transcript, events, currentRound: 49, currentPrompt: "核对第 5 轮" });
    const body = messages.map(m => m.content).join("");
    expect(body).toContain(restriction);
    expect(body).toContain("第五轮结论");
    expect(body).toContain("failed");
    expect(body).toContain("waiting_input");
    expect(body).not.toMatch(/伪造成功|过期决策|sk-zz/);
    expect(messages.filter(m => m.role === "user").map(m => m.content).join("")).not.toContain("第五轮结论");
  });
});
