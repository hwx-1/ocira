import { describe, expect, it } from "vitest";
import {
  EMPTY_ATTACHMENT_PREVIEWS,
  readAttachmentPreviews,
  seedAttachmentPreviews,
  type AttachmentPreview
} from "../lib/attachment-cache";
import { emptyDetail, type ComputerActionEntry, type NodeState, type TaskDetail, type TimelineItem } from "../lib/workspace-types";
import { sliceTurnDetail, sliceTurnPreviews } from "./TaskThread";

function node(id: string, output: string): NodeState {
  return { nodeId: id, title: id, expertId: "default-agent", status: "running", output, resultText: output, thinking: "", phases: [] };
}

function preview(id: string, dataUrl = "data:image/png;base64,a"): AttachmentPreview {
  return { id, name: `${id}.png`, mimeType: "image/png", size: 10, dataUrl };
}

describe("sliceTurnDetail", () => {
  it("只切片本轮节点；其它轮次更新与 lastSeq 增长时复用同一对象", () => {
    const detail: TaskDetail = { ...emptyDetail(true), lastSeq: 1, nodes: { a: node("a", "1"), b: node("b", "1") } };
    const items: TimelineItem[] = [{ kind: "node", nodeId: "a" }];
    const first = sliceTurnDetail(undefined, detail, 1, items);
    expect(Object.keys(first.nodes)).toEqual(["a"]);
    expect(first.lastSeq).toBe(1);

    // 其它轮次的节点在流式更新 + lastSeq 递增：本轮切片引用不变，TurnSection 的 memo 可以跳过
    const otherRoundTick: TaskDetail = { ...detail, lastSeq: 2, nodes: { ...detail.nodes, b: node("b", "2") } };
    expect(sliceTurnDetail(first, otherRoundTick, 1, items)).toBe(first);

    // 本轮节点自身变化：切片更换，内容与 lastSeq 一起更新
    const ownTick: TaskDetail = { ...otherRoundTick, lastSeq: 3, nodes: { ...otherRoundTick.nodes, a: node("a", "2") } };
    const changed = sliceTurnDetail(first, ownTick, 1, items);
    expect(changed).not.toBe(first);
    expect(changed.nodes.a.output).toBe("2");
    expect(changed.lastSeq).toBe(3);
  });

  it("本轮条目数组逐项引用不变时沿用旧数组，避免 props 抖动", () => {
    const detail: TaskDetail = { ...emptyDetail(true), lastSeq: 1, nodes: { a: node("a", "1") } };
    const shared: TimelineItem = { kind: "node", nodeId: "a" };
    const first = sliceTurnDetail(undefined, detail, 1, [shared]);
    // 每帧 items 数组都是新数组，但元素引用相同
    const second = sliceTurnDetail(first, { ...detail, lastSeq: 2 }, 1, [shared]);
    expect(second).toBe(first);
    expect(second.items[0]).toBe(shared);
  });

  it("收口答案按轮次隔离：写入其它轮次的答案不影响本轮切片", () => {
    const detail: TaskDetail = { ...emptyDetail(true), lastSeq: 1, nodes: { a: node("a", "1") } };
    const items: TimelineItem[] = [{ kind: "node", nodeId: "a" }];
    const first = sliceTurnDetail(undefined, detail, 1, items);
    const otherRoundAnswer: TaskDetail = {
      ...detail,
      lastSeq: 2,
      finalAnswers: { 2: { text: "下一轮答案", round: 2 } as unknown as NonNullable<TaskDetail["finalAnswers"]>[number] }
    };
    expect(sliceTurnDetail(first, otherRoundAnswer, 1, items)).toBe(first);
    const ownAnswer: TaskDetail = {
      ...otherRoundAnswer,
      lastSeq: 3,
      finalAnswers: { ...otherRoundAnswer.finalAnswers, 1: { text: "本轮答案", round: 1 } as unknown as NonNullable<TaskDetail["finalAnswers"]>[number] }
    };
    const changed = sliceTurnDetail(first, ownAnswer, 1, items);
    expect(changed).not.toBe(first);
    expect(changed.finalAnswers?.[1]?.text).toBe("本轮答案");
  });

  it("跨轮隔离 swarm、computerActions、workflow 与 input：后续轮更新不击穿历史轮切片", () => {
    const actionR1: ComputerActionEntry = {
      actionId: "a1", taskId: "t1", actionType: "computer.click", status: "completed", frontApp: "Figma", round: 1, timestamp: 1
    };
    const actionR2: ComputerActionEntry = {
      actionId: "a2", taskId: "t1", actionType: "computer.click", status: "running", frontApp: "Figma", round: 2, timestamp: 2
    };
    const base: TaskDetail = {
      ...emptyDetail(true),
      lastSeq: 1,
      nodes: { a: node("a", "1") },
      computerActions: [actionR1],
      computerRound: 2
    };
    const items: TimelineItem[] = [{ kind: "node", nodeId: "a" }];
    const r1First = sliceTurnDetail(undefined, base, 1, items, [], false);
    expect(r1First.computerActions).toEqual([actionR1]);
    expect(r1First.computerRound).toBe(0);

    // 第 2 轮频繁更新 swarm / computerActions / editableWorkflow / workflowLog / input
    const r2Tick: TaskDetail = {
      ...base,
      lastSeq: 99,
      swarm: { agents: [], tasks: [], destroyed: false, destroyedCount: 0 },
      computerActions: [actionR1, actionR2],
      computerRound: 3,
      editableWorkflow: { round: 2, attemptId: "att2" },
      workflowRound: 2,
      workflowLog: [{ round: 2, at: 10, action: "pause" }],
      input: { question: "continue?" } as unknown as TaskDetail["input"]
    };
    expect(sliceTurnDetail(r1First, r2Tick, 1, items, [], false)).toBe(r1First);

    // 第 2 轮自身能拿到属于第 2 轮的切片字段
    const r2Slice = sliceTurnDetail(undefined, r2Tick, 2, [], [], true);
    expect(r2Slice.computerActions).toEqual([actionR2]);
    expect(r2Slice.editableWorkflow?.round).toBe(2);
    expect(r2Slice.input).toBe(r2Tick.input);
  });
});

describe("attachmentPreviews 引用稳定化", () => {
  it("readAttachmentPreviews 在空 key 与缓存未变时复用同一对象引用", () => {
    expect(readAttachmentPreviews("")).toBe(EMPTY_ATTACHMENT_PREVIEWS);
    expect(readAttachmentPreviews("", EMPTY_ATTACHMENT_PREVIEWS)).toBe(EMPTY_ATTACHMENT_PREVIEWS);

    const id = "slice-test-att-1";
    seedAttachmentPreviews([preview(id, "data:image/png;base64,v1")]);
    const first = readAttachmentPreviews(id);
    expect(first[id]?.dataUrl).toBe("data:image/png;base64,v1");
    // 再次读取：缓存条目未变，返回完全相同的对象引用
    expect(readAttachmentPreviews(id, first)).toBe(first);

    // 缓存条目更新：产出新引用
    seedAttachmentPreviews([preview(id, "data:image/png;base64,v2")]);
    const updated = readAttachmentPreviews(id, first);
    expect(updated).not.toBe(first);
    expect(updated[id]?.dataUrl).toBe("data:image/png;base64,v2");
  });

  it("sliceTurnPreviews 按本轮附件 ID 隔离：其它轮次加载新附件不改变本轮引用", () => {
    const p1 = preview("att1");
    const p2 = preview("att2");
    expect(sliceTurnPreviews(undefined, { att1: p1 }, [])).toBe(EMPTY_ATTACHMENT_PREVIEWS);

    const r1First = sliceTurnPreviews(undefined, { att1: p1 }, ["att1"]);
    expect(r1First).toEqual({ att1: p1 });

    // 第 2 轮新增 att2 后全局 previews 换了新对象，但第 1 轮引用不变
    const r1Next = sliceTurnPreviews(r1First, { att1: p1, att2: p2 }, ["att1"]);
    expect(r1Next).toBe(r1First);

    // 第 1 轮自身的 att1 预览更新后，才返回新对象
    const p1Loaded = preview("att1", "data:image/png;base64,loaded");
    const r1Changed = sliceTurnPreviews(r1First, { att1: p1Loaded, att2: p2 }, ["att1"]);
    expect(r1Changed).not.toBe(r1First);
    expect(r1Changed.att1).toBe(p1Loaded);
  });
});
