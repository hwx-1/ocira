import { afterEach, describe, expect, it, vi } from "vitest";
import { SseParser, UpdatePushSubscriber } from "./update-push.js";

const encoder = new TextEncoder();
const encoded = (text: string) => encoder.encode(text);
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 等待条件成立（轮询上限 1s，避免真实定时器用例抖动） */
async function waitFor(check: () => boolean, timeoutMs = 1000) {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("等待条件超时");
    await sleep(5);
  }
}

function frameFor(version: string, publishedAt: number) {
  const release = { version, publishedAt };
  return `id: ${version}:${publishedAt}\nevent: update.available\ndata: ${JSON.stringify(release)}\n\n`;
}

/** 可控 SSE 流：返回 response 并把流控制器暴露出来 */
function controllableStream(signal?: AbortSignal) {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; }
  });
  signal?.addEventListener("abort", () => {
    try { controller?.error(new Error("aborted")); } catch { /* 流已关闭 */ }
  });
  return { response: new Response(body, { status: 200 }), push: (text: string) => controller?.enqueue(encoded(text)) };
}

describe("SSE 解析", () => {
  it("按空行分帧，忽略心跳注释并记录 retry", () => {
    const parser = new SseParser();
    expect(parser.push("retry: 5000\n\n")).toEqual([]);
    expect(parser.retryMs).toBe(5000);
    expect(parser.push(": heartbeat 1\n\n")).toEqual([]);
    // 跨 chunk 的半帧要拼起来
    expect(parser.push("id: 0.5.0:1000\nevent: update.ava")).toEqual([]);
    const frames = parser.push('ilable\ndata: {"version":"0.5.0","publishedAt":1000}\n\n');
    expect(frames).toEqual([
      { id: "0.5.0:1000", event: "update.available", data: '{"version":"0.5.0","publishedAt":1000}' }
    ]);
  });
});

describe("更新推送订阅状态机", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("建连后转发新版本事件；同一版本重复送达只转发一次", async () => {
    const events: Record<string, unknown>[] = [];
    const streams: Array<{ push: (text: string) => void }> = [];
    const open = vi.fn(async (signal: AbortSignal) => {
      const stream = controllableStream(signal);
      streams.push(stream);
      return stream.response;
    });
    const subscriber = new UpdatePushSubscriber({ open, broadcast: (event) => events.push(event), retryMs: 5, heartbeatMs: 200 });
    subscriber.watch();
    await waitFor(() => streams.length === 1);
    await waitFor(() => events.some((event) => event.type === "cloud.update.stream"));
    expect(events[0]).toEqual({ type: "cloud.update.stream", state: "connected", reconnect: false });

    streams[0].push(frameFor("0.5.0", 1000));
    streams[0].push(": heartbeat 1\n\n");
    streams[0].push(frameFor("0.5.0", 1000)); // 重连快照 / 重复广播
    streams[0].push(frameFor("0.4.0", 900)); // 旧版本，丢弃
    streams[0].push("event: update.available\ndata: {\"version\":\"bad\"}\n\n"); // 不合契约，丢弃
    await waitFor(() => events.some((event) => event.type === "cloud.update.available"));
    await sleep(20);
    expect(events.filter((event) => event.type === "cloud.update.available")).toEqual([
      { type: "cloud.update.available", version: "0.5.0", publishedAt: 1000 }
    ]);

    // 新版本再发布：仍然转发
    streams[0].push(frameFor("0.6.0", 2000));
    await waitFor(() => events.filter((event) => event.type === "cloud.update.available").length === 2);
    subscriber.shutdown();
  });

  it("心跳超时判定连接已死并在退避后重连，重连成功标记 reconnect=true", async () => {
    const events: Record<string, unknown>[] = [];
    const streams: Array<{ push: (text: string) => void }> = [];
    const open = vi.fn(async (signal: AbortSignal) => {
      const stream = controllableStream(signal);
      streams.push(stream);
      return stream.response;
    });
    const subscriber = new UpdatePushSubscriber({ open, broadcast: (event) => events.push(event), retryMs: 5, heartbeatMs: 20 });
    subscriber.watch();
    await waitFor(() => streams.length === 1);
    // 不写任何字节：两个心跳周期后判定断线并重连
    await waitFor(() => streams.length === 2);
    const connected = events.filter((event) => event.type === "cloud.update.stream" && event.state === "connected");
    expect(connected).toEqual([
      { type: "cloud.update.stream", state: "connected", reconnect: false },
      { type: "cloud.update.stream", state: "connected", reconnect: true }
    ]);
    expect(events.some((event) => event.type === "cloud.update.stream" && event.state === "disconnected")).toBe(true);
    subscriber.shutdown();
  });

  it("断线后按基准、2 倍、4 倍指数退避重连", async () => {
    vi.useFakeTimers();
    const open = vi.fn(async () => { throw new Error("offline"); });
    const subscriber = new UpdatePushSubscriber({ open, broadcast: () => {}, retryMs: 100, heartbeatMs: 1000 });
    subscriber.watch();
    await flush();
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(399);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(4);
    subscriber.unwatch();
  });

  it("取消订阅后断开连接且不再重连；重复 watch 复用同一条连接", async () => {
    const events: Record<string, unknown>[] = [];
    const streams: Array<{ push: (text: string) => void }> = [];
    const open = vi.fn(async (signal: AbortSignal) => {
      const stream = controllableStream(signal);
      streams.push(stream);
      return stream.response;
    });
    const subscriber = new UpdatePushSubscriber({ open, broadcast: (event) => events.push(event), retryMs: 5, heartbeatMs: 200 });
    expect(subscriber.watch()).toEqual({ watching: true });
    expect(subscriber.watch()).toEqual({ watching: true });
    await waitFor(() => streams.length === 1);
    await sleep(20);
    expect(open).toHaveBeenCalledTimes(1); // 第二个监听者复用同一连接

    expect(subscriber.unwatch()).toEqual({ watching: true }); // 还有监听者
    await sleep(20);
    expect(open).toHaveBeenCalledTimes(1);

    expect(subscriber.unwatch()).toEqual({ watching: false }); // 最后一个监听者离开
    await sleep(40);
    expect(open).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "cloud.update.stream" && event.state === "connected")).toHaveLength(1);
  });

  it("云账号切换会丢弃旧账号的事件去重状态并重新建连", async () => {
    const events: Record<string, unknown>[] = [];
    const streams: Array<{ push: (text: string) => void }> = [];
    const open = vi.fn(async (signal: AbortSignal) => {
      const stream = controllableStream(signal);
      streams.push(stream);
      return stream.response;
    });
    const subscriber = new UpdatePushSubscriber({ open, broadcast: (event) => events.push(event), retryMs: 5, heartbeatMs: 200 });
    subscriber.watch();
    await waitFor(() => streams.length === 1);
    streams[0].push(frameFor("0.5.0", 1000));
    await waitFor(() => events.some((event) => event.type === "cloud.update.available"));

    subscriber.onCloudSessionChanged();
    await waitFor(() => streams.length === 2);
    streams[1].push(frameFor("0.5.0", 1000)); // 新账号的快照：不能因为旧账号处理过而被吞掉
    await waitFor(() => events.filter((event) => event.type === "cloud.update.available").length === 2);
    subscriber.shutdown();
  });
});
