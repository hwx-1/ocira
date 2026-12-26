/** Only parse the public answer returned by publicTextStream. Never interpret
 * reasoning events, replay tokens or provider-private fields as a summary. */
const PREFIX = "【思路摘要】";
const MAX_SUMMARY = 240;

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

  constructor(private readonly emit: (frame: PublicFrame) => void) {}

  append(delta: string) {
    this.text += delta;
    if (this.firstTextAt === undefined && splitAnswer(this.text, false).body.trim()) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 32);
  }

  correct(replacement: string, removeChars: number) {
    this.text = this.text.slice(0, Math.max(0, this.text.length - removeChars)) + replacement;
    this.flush();
  }

  private flush(final = false) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const { body, summary } = splitAnswer(this.text, final);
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
    return { body: this.published.trim(), summary: this.summary || undefined, firstTextAt: this.firstTextAt };
  }
}


/** Validation exceptions can embed entire private provider frames. */
export function publicDiscussionError(reason: string) {
  return /Type validation failed|invalid_union_discriminator/i.test(reason)
    ? "模型返回了不兼容的流式数据，请重试或切换模型。" : reason;
}
