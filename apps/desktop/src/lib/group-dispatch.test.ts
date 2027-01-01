import { describe, expect, it } from "vitest";
import {
  describeDispatchTargets,
  hideDispatchBlocks,
  pruneDispatchTargets,
  resolveDispatchTargetIds,
  toggleAllDispatchTargets,
  toggleDispatchTarget
} from "./group-dispatch";

const members = [
  { id: "a", name: "Alpha", enabled: true },
  { id: "b", name: "Beta", enabled: true },
  { id: "c", name: "Paused", enabled: false }
];

describe("群聊统一成员选择与派活逻辑", () => {
  it("清理停用或已不在群里的成员，并保持群成员顺序", () => {
    expect(pruneDispatchTargets(["c", "b", "ghost", "a"], members)).toEqual(["a", "b"]);
    expect(pruneDispatchTargets([], members)).toEqual([]);
  });

  it("点选与取消单个成员；停用成员点不动", () => {
    expect(toggleDispatchTarget([], "a", members)).toEqual(["a"]);
    expect(toggleDispatchTarget(["a"], "b", members)).toEqual(["a", "b"]);
    expect(toggleDispatchTarget(["a", "b"], "a", members)).toEqual(["b"]);
    expect(toggleDispatchTarget(["a"], "c", members)).toEqual(["a"]);
  });

  it("「全部」一键选中全部启用成员，再点一次清空", () => {
    expect(toggleAllDispatchTargets([], members)).toEqual(["a", "b"]);
    expect(toggleAllDispatchTargets(["b"], members)).toEqual(["a", "b"]);
    expect(toggleAllDispatchTargets(["b", "a"], members)).toEqual([]);
  });

  it("摘要区分默认路由、讨论自动派活与立即并行开工（按执行位置区分共享分支与独立工作树）", () => {
    expect(describeDispatchTargets([], members, "task")).toContain("默认派给首位成员");
    expect(describeDispatchTargets([], members, "chat")).toContain("形成结论后自动派活");
    expect(describeDispatchTargets(["a", "b"], members, "task")).toBe("已选 2 位：Alpha、Beta（并行派发，直连当前分支）");
    expect(describeDispatchTargets(["a", "b"], members, "task", "worktree")).toBe("已选 2 位：Alpha、Beta（并行派发，每人独立工作树）");
    expect(describeDispatchTargets(["a", "b"], members, "chat")).toBe("已选 2 位：Alpha、Beta（先讨论，结论出来后自动并行派活）");
  });

  it("讨论与立即开工两种发送方式都尊重成员多选", () => {
    expect(resolveDispatchTargetIds("chat", ["a", "b"], members)).toEqual(["a", "b"]);
    expect(resolveDispatchTargetIds("task", ["b", "c"], members)).toEqual(["b"]);
  });

  it("隐藏已闭合与流式未闭合的 ```dispatch 机读块", () => {
    expect(hideDispatchBlocks('方案确认如下。\n\n```dispatch\n[{"bot":"Alpha","goal":"A"}]\n```')).toBe("方案确认如下。");
    expect(hideDispatchBlocks("方案确认如下。\n```dispatch\n[{\"bot\":\"Alp")).toBe("方案确认如下。");
  });
});
