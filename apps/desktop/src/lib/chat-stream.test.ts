import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatStream } from "./chat-stream";

function fixture() {
  let now = 0;
  vi.stubGlobal("performance", { now: () => now });
  const frames = new Map<number, () => void>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
  const commit = vi.fn();
  const tick = (ms: number) => {
    now += ms;
    const callbacks = Array.from(frames.values());
    frames.clear();
    for (const callback of callbacks) callback();
  };
  return { stream: createChatStream(commit), frames, commit, tick };
}

afterEach(() => vi.unstubAllGlobals());

describe("普通 / Bot 对话流式合批", () => {
  it("空增量不消耗首块；大块正文直接完整显示，后续同帧只提交一次且不空转", () => {
    const { stream, frames, commit } = fixture();
    const body = "首块".repeat(500);
    stream.push("chat.delta", "");
    stream.push("chat.delta", body);
    expect(commit.mock.calls).toEqual([["chat.delta", body]]);
    expect(frames.size).toBe(0);
    const chunks = Array.from({ length: 500 }, (_, i) => String(i));
    for (const chunk of chunks) stream.push("chat.delta", chunk);
    expect(frames.size).toBe(1);
    [...frames.values()][0]();
    expect(commit.mock.calls).toEqual([["chat.delta", body], ["chat.delta", chunks.join("")]]);
    expect(frames.size).toBe(0);
  });

  it("思考到正文切换按顺序立即直出，done 早于下一帧仍保留最后一段", () => {
    const { stream, frames, commit } = fixture();
    stream.push("chat.thinking", "推");
    stream.push("chat.thinking", "理");
    stream.push("chat.delta", "答");
    expect(commit.mock.calls).toEqual([["chat.thinking", "推"], ["chat.thinking", "理"], ["chat.delta", "答"]]);
    stream.push("chat.delta", "案");
    stream.flush();
    stream.flush();
    expect(commit).toHaveBeenCalledTimes(4);
    expect(commit).toHaveBeenLastCalledWith("chat.delta", "案");
    expect(frames.size).toBe(0);
  });

  it("取消或卸载丢弃待渲染尾片，下一轮独立直出", () => {
    const { stream, frames, commit } = fixture();
    stream.push("chat.delta", "前轮");
    stream.push("chat.delta", "不应串入");
    stream.cancel();
    stream.flush();
    createChatStream(commit).push("chat.delta", "本轮");
    expect(commit.mock.calls).toEqual([["chat.delta", "前轮"], ["chat.delta", "本轮"]]);
    expect(frames.size).toBe(0);
  });

  it("间歇到达的多段文本平滑显示，保留组合字符并在限定时间内追平", () => {
    const { stream, tick, frames, commit } = fixture();
    stream.push("chat.delta", "首");
    tick(150);
    const cluster = "👩🏽‍💻";
    stream.push("chat.delta", cluster.repeat(8));
    stream.push("chat.delta", cluster.repeat(7));
    tick(16);
    const pieces = () => commit.mock.calls.slice(1).map(call => call[1] as string);
    expect(pieces().join("").length).toBeGreaterThan(0);
    expect(pieces().join("").length).toBeLessThan(cluster.length * 15);
    for (let i = 0; i < 6; i++) tick(16);
    expect(pieces().every(piece => piece.length % cluster.length === 0)).toBe(true);
    expect(pieces().join("")).toBe(cluster.repeat(15));
    expect(frames.size).toBe(0);
  });

  it("高速输入恢复后下一帧清空积压，收尾不会等待动画", () => {
    const { stream, tick, frames, commit } = fixture();
    stream.push("chat.delta", "首");
    tick(120);
    stream.push("chat.delta", "慢速间歇输出");
    tick(16);
    stream.push("chat.delta", "快");
    tick(16);
    expect(frames.size).toBe(0);
    tick(150);
    stream.push("chat.delta", "最后一批文字");
    tick(16);
    stream.flush();
    expect(commit.mock.calls.map(call => call[1]).join("")).toBe("首慢速间歇输出快最后一批文字");
    expect(frames.size).toBe(0);
  });

  it("减少动态效果时不拆分分批到达的回复", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const { stream, tick, frames, commit } = fixture();
    stream.push("chat.delta", "首");
    tick(100);
    stream.push("chat.delta", "整批显示");
    tick(16);
    expect(commit).toHaveBeenLastCalledWith("chat.delta", "整批显示");
    expect(frames.size).toBe(0);
  });
});
