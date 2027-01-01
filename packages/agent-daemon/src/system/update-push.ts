import {
  DESKTOP_UPDATE_EVENT,
  DESKTOP_UPDATE_HEARTBEAT_MS,
  DESKTOP_UPDATE_RETRY_MS,
  DesktopUpdateReleaseSchema,
  type DesktopUpdateRelease
} from "@myagent/protocol-sdk";

/**
 * 桌面端更新推送订阅（引擎侧）：
 * 云端 relay 的 GET /v1/updates/stream 是 SSE，要求 Authorization: Bearer accessToken；
 * 云账号凭证只存在于引擎（cloudSession）里，所以由引擎持有这条连接，再把结果以
 * daemon 事件转发给本机桌面端，桌面端不直接访问云端、也不接触 access token：
 * - cloud.update.available：云端发布了新版本（只是敲门，签名清单仍由 Tauri updater 核对）
 * - cloud.update.stream：连接状态；重连成功时带 reconnect=true，供桌面端补一次拉取漏掉的版本
 */

/** 断线重连退避上限：连续失败时最长 60s 重试一次 */
export const UPDATE_PUSH_MAX_RETRY_MS = 60_000;
/** 退避次数上限（2^10 × 基准已远超上限，避免指数无限增长） */
const MAX_BACKOFF_STEPS = 10;

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/** 增量 SSE 解析：空行分帧，`:` 开头是注释（服务端心跳），`retry:` 作为重连基准时长 */
export class SseParser {
  private buffer = "";
  private id: string | undefined;
  private event: string | undefined;
  private data: string[] = [];
  /** 服务端下发的 retry（毫秒）；未下发时为 null */
  public retryMs: number | null = null;

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return frames;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (line === "") {
        const frame = this.take();
        if (frame) frames.push(frame);
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "id") this.id = value;
      else if (field === "event") this.event = value;
      else if (field === "data") this.data.push(value);
      else if (field === "retry") {
        const retry = Number(value);
        if (Number.isFinite(retry) && retry > 0) this.retryMs = Math.min(retry, UPDATE_PUSH_MAX_RETRY_MS);
      }
    }
  }

  private take(): SseFrame | null {
    const data = this.data.join("\n");
    const event = this.event;
    const id = this.id;
    this.data = [];
    this.event = undefined;
    this.id = undefined;
    if (!event && !data) return null;
    return { ...(id === undefined ? {} : { id }), ...(event === undefined ? {} : { event }), data };
  }
}

export interface UpdatePushDeps {
  /** 建立 SSE 连接（生产实现复用 CloudRelay：Bearer 鉴权、401 续期一次、账号切换即中止） */
  open(signal: AbortSignal): Promise<Response>;
  /** 把推送事件转发给本机桌面端 */
  broadcast(event: Record<string, unknown>): void;
  /** 退避基准（默认取契约里的 DESKTOP_UPDATE_RETRY_MS；服务端 retry 帧可覆盖） */
  retryMs?: number;
  /** 心跳周期（默认 DESKTOP_UPDATE_HEARTBEAT_MS）；连续两个周期没有任何字节即判定连接已死 */
  heartbeatMs?: number;
}

/** 桌面端更新推送订阅状态机：watch/unwatch 引用计数 → 建连 → 读帧 → 退避重连 */
export class UpdatePushSubscriber {
  private watchers = 0;
  private generation = 0;
  private active?: AbortController;
  private attempt = 0;
  private lastEventId: string | null = null;
  private lastPublishedAt = -1;
  /** 是否成功建连过：用于区分首连与重连（重连才让桌面端补拉一次） */
  private connectedOnce = false;
  private retryMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly deps: UpdatePushDeps) {
    this.retryMs = deps.retryMs ?? DESKTOP_UPDATE_RETRY_MS;
    this.heartbeatMs = deps.heartbeatMs ?? DESKTOP_UPDATE_HEARTBEAT_MS;
  }

  /** 桌面端开始监听（引用计数）：首个监听者建立 SSE，其余复用同一连接 */
  watch(): { watching: boolean } {
    this.watchers += 1;
    if (this.watchers === 1) this.restart();
    return { watching: true };
  }

  /** 桌面端停止监听（组件卸载 / 窗口关闭）：最后一个监听者离开即断开 SSE 并停止重连 */
  unwatch(): { watching: boolean } {
    this.watchers = Math.max(0, this.watchers - 1);
    if (this.watchers === 0) this.stop();
    return { watching: this.watchers > 0 };
  }

  /** 云账号切换/登出：丢弃旧账号的去重状态（不跨账号复用事件 id），按需重新建连 */
  onCloudSessionChanged() {
    this.lastEventId = null;
    this.lastPublishedAt = -1;
    this.connectedOnce = false;
    this.retryMs = this.deps.retryMs ?? DESKTOP_UPDATE_RETRY_MS;
    if (this.watchers > 0) this.restart();
  }

  /** 引擎退出：连同所有监听者一起关闭 */
  shutdown() {
    this.watchers = 0;
    this.stop();
  }

  /** 当前监听状态（测试与诊断用） */
  status() {
    return { watching: this.watchers > 0, attempts: this.attempt };
  }

  private restart() {
    this.stop();
    this.attempt = 0;
    void this.run(this.generation);
  }

  private stop() {
    this.generation += 1;
    this.active?.abort();
    this.active = undefined;
  }

  private async run(gen: number) {
    const stopper = new AbortController();
    this.active = stopper;
    let reconnected = this.connectedOnce;
    while (gen === this.generation && this.watchers > 0 && !stopper.signal.aborted) {
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      stopper.signal.addEventListener("abort", abort, { once: true });
      try {
        const response = await this.deps.open(attempt.signal);
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`更新推送订阅失败（HTTP ${response.status}）`);
        }
        // 建连成功即重置退避计数；重连时通知桌面端补一次拉取
        this.attempt = 0;
        this.connectedOnce = true;
        this.deps.broadcast({ type: "cloud.update.stream", state: "connected", reconnect: reconnected });
        reconnected = true;
        await this.pump(response.body, attempt);
      } catch {
        // 网络中断、401 未续期成功、账号切换都会走到这里：统一交给下面的退避重连
      } finally {
        stopper.signal.removeEventListener("abort", abort);
      }
      if (gen !== this.generation || stopper.signal.aborted) return;
      this.deps.broadcast({ type: "cloud.update.stream", state: "disconnected", reconnect: false });
      await this.sleep(this.backoff(), stopper.signal);
    }
  }

  /** 指数退避：基准、2×基准、4×基准…封顶 UPDATE_PUSH_MAX_RETRY_MS */
  private backoff(): number {
    const delay = Math.min(this.retryMs * 2 ** this.attempt, UPDATE_PUSH_MAX_RETRY_MS);
    this.attempt = Math.min(this.attempt + 1, MAX_BACKOFF_STEPS);
    return delay;
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async pump(body: ReadableStream<Uint8Array>, attempt: AbortController): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    // 服务端每 25s 写一条注释心跳：连续两个周期收不到任何字节即判定连接已死，主动断开重连
    let stall: ReturnType<typeof setTimeout> | undefined;
    const rearm = () => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => attempt.abort(), this.heartbeatMs * 2);
    };
    rearm();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (!value || value.length === 0) continue;
        rearm();
        for (const frame of parser.push(decoder.decode(value, { stream: true }))) this.handleFrame(frame);
        if (parser.retryMs) this.retryMs = parser.retryMs;
      }
    } finally {
      if (stall) clearTimeout(stall);
      void reader.cancel().catch(() => undefined);
    }
  }

  /** 只消费 update.available；同一版本事件去重（重连快照与广播可能重复送达） */
  private handleFrame(frame: SseFrame) {
    if (frame.event !== DESKTOP_UPDATE_EVENT) return;
    let release: DesktopUpdateRelease;
    try {
      release = DesktopUpdateReleaseSchema.parse(JSON.parse(frame.data));
    } catch {
      return; // 载荷不合契约直接丢弃，等下次发布或重连快照
    }
    const id = frame.id || `${release.version}:${release.publishedAt}`;
    if (id === this.lastEventId || release.publishedAt < this.lastPublishedAt) return;
    this.lastEventId = id;
    this.lastPublishedAt = release.publishedAt;
    this.deps.broadcast({ type: "cloud.update.available", version: release.version, publishedAt: release.publishedAt });
  }
}
