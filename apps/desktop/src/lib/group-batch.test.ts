import { describe, expect, it } from "vitest";
import type { GroupTaskStreamItem } from "../hooks/useCollab";
import type { GroupMessageView, WorkerInfo } from "./workspace-types";
import {
  batchItemSummary,
  buildBatchItems,
  cleanGroupSummary,
  deriveTaskSteps,
  resolvePaneColumns
} from "./group-batch";

const stream = (patch: Partial<GroupTaskStreamItem> = {}): GroupTaskStreamItem => ({
  taskId: "t1",
  status: "running",
  thinking: "",
  thinkingStartedAt: null,
  output: "",
  ...patch
});

const msg = (patch: Partial<GroupMessageView> = {}): GroupMessageView => ({
  id: 1,
  groupId: "g1",
  sender: "bot",
  botId: "b1",
  kind: "progress",
  content: "",
  taskId: "t1",
  meta: null,
  createdAt: 0,
  ...patch
});

const dispatch = (patch: { botId?: string; taskId?: string; status?: string } = {}) => ({
  botId: patch.botId ?? "b1",
  botName: "Bot 一",
  workerId: "w1",
  taskId: patch.taskId ?? "t1",
  status: patch.status ?? "accepted"
});

describe("deriveTaskSteps", () => {
  it("优先使用任务流里的 steps", () => {
    const steps = deriveTaskSteps(stream({ steps: [{ id: "s1", title: "读取文件", status: "running" }] }), []);
    expect(steps).toEqual([{ id: "s1", title: "读取文件", status: "running" }]);
  });

  it("老任务回退到 plan 消息并按 node 状态推导", () => {
    const plan = msg({
      kind: "progress",
      meta: { kind: "plan", steps: [{ id: "n1", title: "改代码" }, { id: "n2", title: "跑测试" }] }
    });
    const running = msg({ id: 2, meta: { nodeId: "n1", status: "running" } });
    const done = msg({ id: 3, meta: { nodeId: "n2", status: "completed" } });
    expect(deriveTaskSteps(undefined, [plan, running, done])).toEqual([
      { id: "n1", title: "改代码", status: "running" },
      { id: "n2", title: "跑测试", status: "completed" }
    ]);
  });
});

describe("buildBatchItems", () => {
  const base = {
    taskMessages: new Map<string, GroupMessageView[]>(),
    streams: {},
    pendingApprovalTaskIds: new Set<string>()
  };

  it("待审批优先于运行状态，且不视为结束", () => {
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      streams: { t1: stream({ phase: "核心实现" }) },
      pendingApprovalTaskIds: new Set(["t1"])
    });
    expect(item.status).toBe("awaiting_approval");
    expect(item.terminal).toBe(false);
    expect(item.currentLabel).toBe("等待人工审批后继续执行");
  });

  it("有结果消息时以结果状态为准，并带出结果与分支信息", () => {
    const messages = new Map<string, GroupMessageView[]>([
      [
        "t1",
        [
          msg({ id: 1, meta: { branch: "myagent/t1", changedFiles: 3 } }),
          msg({ id: 2, kind: "result", content: "任务完成", meta: { status: "completed", result: "已修复 3 个问题" } })
        ]
      ]
    ]);
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      taskMessages: messages,
      streams: { t1: stream({ branch: "myagent/t1" }) }
    });
    expect(item.status).toBe("completed");
    expect(item.terminal).toBe(true);
    expect(item.result).toBe("已修复 3 个问题");
    expect(item.resultMessageId).toBe(2);
    expect(item.branch).toBe("myagent/t1");
    expect(item.changedFiles).toBe(3);
    expect(batchItemSummary(item)).toContain("已修复 3 个问题");
  });

  it("完成但没有结果正文时摘要留空，交给界面决定是否回退", () => {
    const messages = new Map<string, GroupMessageView[]>([
      ["t1", [msg({ kind: "result", meta: { status: "completed" } })]]
    ]);
    const [item] = buildBatchItems({ ...base, dispatches: [dispatch()], taskMessages: messages });
    expect(item.status).toBe("completed");
    expect(batchItemSummary(item)).toBe("");
  });

  it("失败时收起摘要取错误首行，仍在运行时取当前步骤", () => {
    const messages = new Map<string, GroupMessageView[]>([
      ["t1", [msg({ kind: "result", meta: { status: "failed", error: "AI_RetryError: Failed after 3 attempts." } })]]
    ]);
    const [failed] = buildBatchItems({ ...base, dispatches: [dispatch()], taskMessages: messages });
    expect(failed.status).toBe("failed");
    expect(batchItemSummary(failed)).toBe("AI_RetryError: Failed after 3 attempts.");

    const [running] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      streams: {
        t1: stream({ steps: [{ id: "s1", title: "正在跑测试", status: "running" }] })
      }
    });
    expect(batchItemSummary(running)).toBe("正在跑测试");
  });

  it("任务已结算时，不被旧的审批提示或运行消息覆盖", () => {
    const result = msg({ kind: "result", meta: { status: "failed", error: "启动配置错误" } });
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      taskMessages: new Map([["t1", [result]]]),
      streams: { t1: stream() },
      pendingApprovalTaskIds: new Set(["t1"])
    });
    expect(item).toMatchObject({ terminal: true, status: "failed", awaitingApproval: false, error: "启动配置错误" });
  });

  it("重连后从持久化消息恢复等待回答，不把它算作运行或完成", () => {
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      taskMessages: new Map([["t1", [msg({ meta: { status: "waiting_input" } })]]])
    });
    expect(item).toMatchObject({ terminal: false, status: "waiting_input", currentLabel: "等待你的回答" });
  });

  it("新一轮开始后不展示同一个工作区旧一轮的失败或结果", () => {
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      taskMessages: new Map([["t1", [
        msg({ id: 2, kind: "result", meta: { status: "failed", error: "旧错误" } }),
        msg({ id: 3, content: "开始执行任务", meta: { status: "running" } })
      ]]])
    });
    expect(item).toMatchObject({ terminal: false, status: "running" });
    expect(item.error).toBeUndefined();
    expect(item.resultMessageId).toBeUndefined();
  });

  it("在结果消息缺失时，从同一个任务的持久化 worker 恢复状态", () => {
    const [recovered] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      workers: new Map([["w1", { id: "w1", taskId: "t1", state: "interrupted" } as WorkerInfo]])
    });
    const [unrelated] = buildBatchItems({
      ...base,
      dispatches: [dispatch()],
      workers: new Map([["w1", { id: "w1", taskId: "t2", state: "interrupted" } as WorkerInfo]])
    });
    expect(recovered).toMatchObject({ terminal: true, status: "interrupted" });
    expect(unrelated.status).toBe("running");
  });

  it("部分成员未创建工作区时，保留失败原因而非丢掉该成员", () => {
    const [running, failed] = buildBatchItems({
      ...base,
      dispatches: [dispatch(), { ...dispatch({ botId: "b2", status: "failed" }), taskId: "", workerId: "", error: "工作区不可用" }]
    });
    expect(running.status).toBe("running");
    expect(failed).toMatchObject({ botId: "b2", taskId: "", status: "failed", terminal: true });
    expect(batchItemSummary(failed)).toBe("工作区不可用");
  });

  it("dispatch 排队中且没有事件流时显示排队", () => {
    const [item] = buildBatchItems({
      ...base,
      dispatches: [dispatch({ status: "queued" })]
    });
    expect(item.status).toBe("queued");
    expect(item.currentLabel).toBe("排队中");
  });
});

describe("resolvePaneColumns", () => {
  it("4 个 Bot 在常见聊天宽度下排成一排四栏", () => {
    expect(resolvePaneColumns(4, 860)).toBe(4);
    expect(resolvePaneColumns(4, 1040)).toBe(4);
  });

  it("宽度不足时降为 2×2，极窄时 1 栏", () => {
    expect(resolvePaneColumns(4, 660)).toBe(2);
    expect(resolvePaneColumns(4, 600)).toBe(2);
    expect(resolvePaneColumns(4, 380)).toBe(1);
  });

  it("1~3 个 Bot 各自铺满一行；5 个以上最多 3 栏", () => {
    expect(resolvePaneColumns(1, 800)).toBe(1);
    expect(resolvePaneColumns(2, 800)).toBe(2);
    expect(resolvePaneColumns(3, 800)).toBe(3);
    expect(resolvePaneColumns(6, 1200)).toBe(3);
  });
});

describe("cleanGroupSummary", () => {
  it("剔除内部编排协议行并压缩空行", () => {
    const raw = "🧠 [主控强模型] 内部计划\n真实结论\n\n\n第二段";
    expect(cleanGroupSummary(raw)).toBe("真实结论\n\n第二段");
  });
});
