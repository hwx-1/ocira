import { describe, expect, it } from "vitest";
import { buildTurnConversationMessages } from "./turn-history.js";

describe("buildTurnConversationMessages (Codex 多轮对话历史)", () => {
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
});
