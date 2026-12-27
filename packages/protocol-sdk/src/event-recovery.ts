// Dependency-free shared client for the Web and native mobile transports.
// One instance per pairing. Each connection has a new generation, even on the same socket wrapper.
// This SDK has no dependency on Node or DOM declarations. Both transports
// provide timers, but the underlying handle is deliberately opaque.
declare function setTimeout(callback: () => void, delay: number): unknown;
declare function clearTimeout(timer: unknown): void;
type Frame = { type?: unknown; seq?: unknown; streamToken?: unknown; toSeq?: unknown };
type Subscription = { streamToken: string; headSeq: number; resumedFromSeq: number };
type Ack = { streamToken: string; lastAckedSeq: number; catchUpTo?: number };
type Page<T> = { events: { seq: number; event: T }[]; nextSinceSeq?: number; hasMore?: boolean; historyPruned?: boolean };
type RecoveryOptions<T> = {
  request<R>(method: string, params: Record<string, unknown>): Promise<R>;
  apply(event: T, replay: boolean): void;
  onRecovered(): void;
  onPruned(): void;
  onInterrupted(interrupted: boolean): void;
};

const valid = (seq: unknown): seq is number => typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0;
const INVALID_TOKEN = -34014;

export class RemoteEventRecovery<T extends Frame> {
  private generation = 0;
  private connected = false;
  private initialized = false;
  private subscribed = false;
  private running = false;
  private token?: string;
  private applied = 0;
  private confirmed = 0;
  private outstanding = 0;
  private target = 0;
  private recovering = false;
  private more = false;
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: RecoveryOptions<T>) {}

  get progress() {
    return { applied: this.applied, confirmed: this.confirmed, target: this.target,
      recovering: this.recovering, interrupted: this.failures !== 0 };
  }

  disconnect() {
    this.connected = this.subscribed = this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  connect() {
    this.disconnect();
    this.connected = this.recovering = true;
    return this.flush();
  }

  receive(event: T) {
    if (!this.connected) return;
    if (event.type === "remote.stream_gap") {
      if (this.subscribed && event.streamToken && event.streamToken !== this.token) return;
      if (!valid(event.toSeq)) return;
      this.target = Math.max(this.target, event.toSeq);
      this.recovering = true;
      if (!this.failures) void this.flush();
      return;
    }
    const seq = event.seq;
    if (!valid(seq) || !seq) return this.options.apply(event, false);
    if (seq <= this.applied) return;
    // Do not jump the replay cursor over an unfinished page. These events are
    // already durable at the host and will be read in order by the next page.
    if (this.recovering) {
      this.target = Math.max(this.target, seq);
      return;
    }
    this.options.apply(event, false);
    this.applied = seq;
    this.outstanding++;
    if (this.outstanding >= 20 && !this.failures) void this.flush();
    else this.schedule(2000);
  }

  private schedule(ms: number) {
    if (!this.connected || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
  }

  async flush() {
    if (!this.connected || this.running) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const version = this.generation;
    const current = () => version === this.generation && this.connected;
    this.running = true;
    try {
      if (!this.subscribed) {
        const beforeSubscribe = this.target;
        const resume = this.token ? { streamToken: this.token, lastSeq: this.applied } : undefined;
        const subscription = await this.options.request<Subscription>("remote.subscribe", resume ? { resume } : {});
        if (!current()) return;
        const { streamToken, headSeq, resumedFromSeq } = subscription;
        if (!streamToken || !valid(headSeq) || !valid(resumedFromSeq) || resumedFromSeq > headSeq) throw Error("无效订阅");
        this.token = streamToken;
        if (!this.initialized) this.applied = resumedFromSeq;
        if (headSeq < this.applied || headSeq < beforeSubscribe) {
          this.options.onPruned();
          this.applied = 0;
          // A frame received while subscribe was in flight can be newer than
          // the returned snapshot. Never discard that new recovery target.
          if (this.target === beforeSubscribe) this.target = headSeq;
        }
        this.initialized = this.subscribed = true;
        this.target = Math.max(this.target, headSeq);
        this.confirmed = Math.min(this.applied, resumedFromSeq);
        this.outstanding = 0;
      }
      // Bound each turn of the loop. Even an unlimited producer cannot monopolize this connection.
      for (let page = 0; page < 64 && current(); page++) {
        if (this.more || this.applied < this.target) {
          const sinceSeq = this.applied;
          const result = await this.options.request<Page<T>>("task.events", { sinceSeq, limit: 500 });
          if (!current()) return;
          if (result.historyPruned) this.options.onPruned();
          for (const row of result.events) {
            if (!current()) return;
            if (!valid(row.seq) || row.seq <= this.applied) continue;
            this.options.apply({ ...row.event, seq: row.seq }, true);
            this.applied = row.seq;
          }
          if (valid(result.nextSinceSeq)) this.applied = Math.max(this.applied, result.nextSinceSeq);
          this.more = result.hasMore ?? result.events.length >= 500;
          if (this.applied === sinceSeq && (this.more || this.applied < this.target)) throw Error("事件补拉没有推进");
        }
        const seq = this.applied;
        const sent = this.outstanding;
        if (seq > this.confirmed || this.recovering) {
          const ack = await this.options.request<Ack>("remote.ack", { streamToken: this.token, seq });
          if (!current()) return;
          if (ack.streamToken !== this.token || !valid(ack.lastAckedSeq) || ack.lastAckedSeq < seq ||
              (ack.catchUpTo !== undefined && !valid(ack.catchUpTo))) throw Error("事件确认不匹配");
          this.confirmed = seq;
          this.outstanding -= sent;
          this.target = Math.max(this.target, ack.catchUpTo ?? 0);
          if (this.applied < this.target) this.recovering = true;
        }
        if (this.more || this.applied < this.target) continue;
        if (this.failures) this.options.onInterrupted(false);
        this.failures = 0;
        if (this.recovering) {
          this.recovering = false;
          this.options.onRecovered();
        }
        if (this.outstanding) this.schedule(this.outstanding >= 20 ? 0 : 2000);
        return;
      }
      if (current()) this.schedule(0);
    } catch (error) {
      if (!current()) return;
      this.failures++;
      this.recovering = true;
      if ((error as { code?: number } | null)?.code === INVALID_TOKEN || this.failures % 3 === 0) {
        this.subscribed = false;
        this.token = undefined;
      }
      this.options.onInterrupted(true);
      clearTimeout(this.timer);
      this.timer = undefined;
      this.schedule(Math.min(15000, 250 * 2 ** Math.min(this.failures - 1, 6)));
    } finally {
      if (current()) this.running = false;
    }
  }
}
