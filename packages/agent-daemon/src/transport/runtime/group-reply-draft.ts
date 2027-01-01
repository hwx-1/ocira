/** Only parse the public answer returned by publicTextStream. Never interpret
 * reasoning events, replay tokens or provider-private fields as a summary. */
const PREFIX = "【思路摘要】";
const MAX_SUMMARY = 240;

/** One idle window per Bot, across reconnects and provider fallbacks. A retry
 * notice is not progress. Active reasoning and long answers may keep running. */
export function watchGroupReply(maxMs = 180_000): { signal: AbortSignal; progress(text: boolean): void; dispose(): void } {
  const controller = new AbortController();
  const expire = () => controller.abort(new Error("模型长时间没有返回新内容，已停止等待。请重试或切换模型。"));
  const deadline = setTimeout(() => controller.abort(new Error("本轮讨论已达时限，已停止等待。请重试或切换模型。")), maxMs);
  let timer = setTimeout(expire, 120_000);
  let started = false;
  const dispose = () => { clearTimeout(timer); clearTimeout(deadline); };
  controller.signal.addEventListener("abort", dispose, { once: true });
  return {
    signal: controller.signal,
    progress(text: boolean) {
      if (controller.signal.aborted) return;
      if (text && !started) {
        started = true;
        clearTimeout(timer);
        timer = setTimeout(expire, 60_000);
      } else {
        timer.refresh();
      }
    },
    dispose
  };
}

/** An adapter ignoring abort must not retain a turn or publish a late response. */
export async function* boundedReply<T>(source: AsyncIterable<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const iterator = source[Symbol.asyncIterator]();
  let rejectPending: ((reason: unknown) => void) | undefined;
  const stop = () => rejectPending?.(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await new Promise<IteratorResult<T>>((resolve, reject) => {
        rejectPending = reject;
        iterator.next().then(resolve, reject);
      });
      rejectPending = undefined;
      if (part.done) return;
      yield part.value;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    void iterator.return?.().catch(() => {});
  }
}

function splitAnswer(text: string, final: boolean) {
  const head = text.trimStart();
  if (!final && PREFIX.startsWith(head)) return { body: "", summary: "" };
  if (head.startsWith(PREFIX)) {
    const end = head.indexOf("\n");
    const line = head.slice(PREFIX.length, end < 0 ? undefined : end).trim();
    const body = end < 0 ? "" : head.slice(end + 1);
    // If the model ignored the format or returned only one line, keep the answer.
    if (line.length <= MAX_SUMMARY && !line.includes("```") && (!final || body.trim())) {
      return { body, summary: line };
    }
  }
  return { body: text, summary: "" };
}

interface PublicFrame {
  phase: "delta" | "summary";
  delta?: string;
  summary?: string;
  replace?: boolean;
}

/** Coalesce bursts before IPC. Send the first visible answer immediately and
 * reconcile a provider replay against the published draft, including deletions. */
export class GroupReplyDraft {
  private timer?: ReturnType<typeof setTimeout>;
  private published = "";
  private summary = "";
  private text = "";
  private firstTextAt?: number;

  constructor(private readonly emit: (frame: PublicFrame) => void,
    private readonly present: (text: string) => string = text => text) {}

  /** Only the prefix already emitted. The coalescing timer will send the tail. */
  snapshot() {
    return { delta: this.published, summary: this.summary, replace: true };
  }

  append(delta: string) {
    this.text += delta;
    if (this.firstTextAt === undefined && splitAnswer(this.text, false).body.trim()) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 32);
  }

  correct(replacement: string, removeChars: number) {
    this.text = this.text.slice(0, Math.max(0, this.text.length - removeChars)) + replacement;
    this.flush();
  }

  reset() {
    this.text = "";
    this.flush();
  }

  private flush(final = false) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const { body: raw, summary: outline } = splitAnswer(this.text, final);
    const summary = this.present(outline);
    const body = this.present(raw);
    if (body === this.published && summary === this.summary) return;
    const replace = !body.startsWith(this.published);
    const delta = replace ? body : body.slice(this.published.length);
    if (delta.trim()) this.firstTextAt ??= Date.now();
    this.emit({
      phase: delta || replace ? "delta" : "summary",
      ...(delta || replace ? { delta } : {}),
      ...(replace ? { replace } : {}),
      ...(summary !== this.summary ? { summary } : {})
    });
    this.published = body;
    this.summary = summary;
  }

  finish() {
    this.flush(true);
    return { body: splitAnswer(this.text, true).body.trim(), summary: this.summary || undefined, firstTextAt: this.firstTextAt };
  }
}

/** The private control line is withheld even if a token or reconnect splits its prefix. */
export function publicReviewText(raw: string) {
  const body = raw.split(/(?:^|\n)[ \t>*_~`#-]*REVIEW[ \t*_~`]*[:：]/iu, 1)[0] ?? "";
  const last = body.slice(body.lastIndexOf("\n") + 1).replace(/^[\s>*_~`#-]+/u, "").trimEnd();
  const visible = last && "REVIEW:".startsWith(last.toUpperCase()) ? body.slice(0, body.lastIndexOf("\n") + 1) : body;
  // Wait for a printable character before publishing a trailing line break. A
  // terminal control line must not produce a replace frame for unchanged text.
  return visible.replace(/^(?:【(?:总控|验收阶段)】\s*)+/u, "").trimEnd();
}

/** Validation exceptions can embed entire private provider frames. */
export function publicDiscussionError(reason: string) {
  return /Type validation failed|invalid_union_discriminator/i.test(reason)
    ? "模型返回了不兼容的流式数据，请重试或切换模型。" : reason;
}
