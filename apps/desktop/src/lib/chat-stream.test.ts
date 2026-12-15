import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatStream } from "./chat-stream";

function fixture() {
  const frames = new Map<number, () => void>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
  const commit = vi.fn();
  return { stream: createChatStream(commit), frames, commit };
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
});
