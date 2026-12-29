import { afterEach, describe, expect, it } from "vitest";
import { chatPrediction, groupPrediction, matchingPrompts, taskPrediction } from "./prompt-prediction";
import { setLanguage } from "./i18n";
import { emptyDetail, type ChatMessageView, type GroupMessageView, type TaskSummary } from "./workspace-types";

const task: TaskSummary = { id: "t1", status: "completed", prompt: "secret", workspacePath: "/proj", createdAt: 1, updatedAt: 2 };
const answer: ChatMessageView = { id: 1, sessionId: "c1", role: "assistant", content: "需要配置 vite", createdAt: 1 };
const group: GroupMessageView = { id: 1, groupId: "g1", sender: "bot", botId: "bot", kind: "text",
  content: "配置", taskId: null, meta: null, createdAt: 1 };

describe("local prompt predictions", () => {
  afterEach(() => setLanguage("zh"));

  it("retains all three task starters and preserves the literal typed prefix", () => {
    const prompts = taskPrediction(null)!.prompts;
    expect(prompts).toHaveLength(3);
    expect(matchingPrompts(prompts, "运行")).toEqual([prompts[1]]);
    expect(matchingPrompts(["Run tests"], "ru")).toEqual(["run tests"]);
    for (const value of [prompts[0], " ", "自己写的", "/skill", "@成员", "运行\n"]) {
      expect(matchingPrompts(prompts, value)).toEqual([]);
    }
  });

  it("uses the selected task state but never suggests an answer to a pending decision", () => {
    expect(taskPrediction(task)).toBeNull();
    for (const status of ["running", "queued", "waiting_input"] as const) {
      expect(taskPrediction({ ...task, status }, emptyDetail(true))).toBeNull();
    }
    expect(taskPrediction({ ...task, worktreeState: "discarded" }, emptyDetail(true))).toBeNull();
    expect(taskPrediction({ ...task, status: "failed" }, emptyDetail(true))?.prompts[0]).toContain("失败原因");
    expect(taskPrediction({ ...task, status: "interrupted" }, emptyDetail(true))?.prompts[0]).toContain("已完成");
    expect(taskPrediction(task, emptyDetail(true))?.prompts[0]).toContain("回归测试");
  });

  it("looks only at current visible results, never copying content into a draft", () => {
    const detail = emptyDetail(true);
    detail.nodes.x = { nodeId: "x", title: "x", expertId: "e", status: "completed", phases: [],
      output: "异常", thinking: "报错", resultText: "README secret" };
    detail.items.push({ kind: "node", nodeId: "x" });
    const current = taskPrediction(task, detail);
    expect(current?.prompts[0]).toContain("文档");
    expect(current?.prompts.join("")).not.toContain("secret");
    detail.items.push({ kind: "follow_up", round: 2, prompt: "secret" });
    expect(taskPrediction({ ...task, round: 2 }, detail)?.prompts[0]).toContain("回归测试");
  });

  it("prefers dynamic TurnFollowUp nextSteps over static local templates", () => {
    const detail = emptyDetail(true);
    detail.roundFollowUps = {
      1: {
        stage: { title: "阶段 1 完成", completed: ["新增协议字段"], paused: true },
        question: "下一步希望怎么推进？",
        nextSteps: [
          { label: "继续实现桌面端 UI", prompt: "继续实现桌面端阶段摘要卡片与交互", kind: "continue" },
          { label: "补充测试", prompt: "为阶段摘要和回放逻辑补充单测", kind: "verify" }
        ]
      }
    };
    expect(taskPrediction(task, detail)?.prompts).toEqual([
      "继续实现桌面端阶段摘要卡片与交互",
      "为阶段摘要和回放逻辑补充单测"
    ]);
    // Still suppresses prediction while waiting for a structured user.ask decision
    detail.input = {
      requestId: "00000000-0000-4000-8000-000000000001",
      round: 1,
      sections: [{ nodeId: "step_1", questions: [{ question: "选哪一个？" }] }]
    };
    expect(taskPrediction(task, detail)).toBeNull();
  });

  it("scopes suggestions to committed replies from the active session", () => {
    const run = (row: Partial<ChatMessageView>) => chatPrediction("c1", { ...answer, ...row }, "chat");
    expect(run({})?.prompts[0]).toContain("示例");
    expect(run({ content: "未验证" })?.prompts[0]).toContain("回归");
    expect(run({ content: "测试全部通过" })?.prompts[0]).toContain("潜在风险");
    expect(run({ content: " " })).toBeNull();
    expect(run({ id: -1 })).toBeNull();
    expect(run({ sessionId: "other" })).toBeNull();
    expect(run({ role: "user" })).toBeNull();
    expect(run({ task: { id: "t", status: "waiting_approval" } })).toBeNull();
    expect(run({ task: { id: "t", status: "failed" } })?.prompts[0]).toContain("失败原因");
    expect(run({ task: { id: "t", status: "completed", result: "  " } })?.prompts[0]).toContain("示例");
  });

  it("keeps private and group scopes apart, and excludes approvals and progress", () => {
    expect(chatPrediction(null, undefined, "bot")?.prompts).toHaveLength(3);
    expect(chatPrediction("private", undefined, "private")?.prompts.join("")).not.toContain("MEMORY.md");
    expect(groupPrediction("g1", group)?.prompts[0]).toContain("进度");
    expect(groupPrediction("g2", group)).toBeNull();
    expect(groupPrediction("g1", { ...group, kind: "approval" })).toBeNull();
    expect(groupPrediction("g1", { ...group, kind: "progress" })).toBeNull();
  });

  it("localizes all suggestions including task starters", () => {
    setLanguage("en");
    expect(taskPrediction(null)?.prompts[0]).toContain("Review");
    expect(chatPrediction("c1", answer, "chat")?.prompts[0]).toContain("working example");
    expect(groupPrediction("g1", group)?.prompts[0]).toContain("progress");
  });
});
