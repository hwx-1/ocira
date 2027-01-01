import { timing } from "../context/turn-timing.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelRetryEvent } from "@myagent/protocol-sdk";

export type RetryListener = (event: ModelRetryEvent) => void;
export class ModelConnectionError extends Error {}
/** Only the platform adapter can attest that this was a signed tool continuation. */
export class GeminiSignatureRejectedError extends Error {
  constructor(readonly contextReset = false) { super("Gemini 网关拒绝了工具调用的思考签名（HTTP 400）"); }
}

const networkCode = /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EAI_AGAIN|ENOTFOUND|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ERR_STREAM_PREMATURE_CLOSE)\b/i;
const transientCodes = new Set(["TIMEOUT", "UNAVAILABLE", "RATE_LIMITED", "RATE_LIMIT_EXCEEDED",
  "SERVER_ERROR", "OVERLOADED_ERROR", "STREAM_INTERRUPTED"]);

// Only the wire adapter knows that its next request will be different.
// String matching here could retry a tool failure or an arbitrary HTTP 400.
function hasFreshContext(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && depth < 6; depth++) {
    if (current instanceof GeminiSignatureRejectedError) return current.contextReset;
    const e = current as Record<string, unknown>;
    if (e.name === "AbortError" || e.name === "AI_ToolExecutionError" || e.code === "ABORT_ERR") return false;
    current = e.cause;
  }
  return false;
}

function retryAfter(headers: unknown): number | undefined {
  if (!headers || typeof headers !== "object") return;
  const raw = headers instanceof Headers ? headers.get("retry-after")
    : Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  if (raw == null) return;
  const ms = /^\d+(?:\.\d+)?$/.test(String(raw).trim()) ? Number(raw) * 1000 : Date.parse(String(raw)) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** Only classify model transport failures. Never use a provider's raw message in a progress event. */
export function retryableFailure(error: unknown): { reason: string; retryAfterMs?: number } | undefined {
  let current = error;
  for (let depth = 0; current && depth < 6; depth++) {
    if (current instanceof GeminiSignatureRejectedError) return;
    const e = current as Record<string, unknown>;
    const code = String(e.code ?? e.type ?? "").toUpperCase();
    const message = String(e.message ?? current);
    if (e.name === "AbortError" || code === "CANCELLED" || code === "ABORT_ERR" ||
        e.name === "AI_ToolExecutionError" || e.name === "AI_InvalidToolArgumentsError") return;
    if (/insufficient[_ ]quota|quota[_ ]exceeded|insufficient[_ ]balance|billing_hard_limit|余额不足|额度已用尽/i
      .test([code, message, e.responseBody].join(" "))) return;
    const status = Number(e.statusCode ?? e.status ?? e.httpStatus);
    if (status >= 400) {
      if (![408, 425, 429, 500, 502, 503, 504, 507, 508, 520, 521, 522, 523, 524, 529].includes(status)) return;
      return { reason: `HTTP ${status}`, retryAfterMs: retryAfter(e.responseHeaders ?? e.headers) };
    }
    if (["UNAUTHORIZED", "INVALID_PARAMS", "PROTOCOL_MISMATCH", "INVALID_REQUEST_ERROR", "CONTEXT_LENGTH_EXCEEDED"].includes(code)) return;
    const match = networkCode.exec(code) ?? networkCode.exec(message);
    if (match) return { reason: match[1].toUpperCase() };
    if (transientCodes.has(code)) {
      const retryAfterMs = typeof e.retryAfterMs === "number" && Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : undefined;
      return { reason: code, retryAfterMs };
    }
    if (e.name === "TimeoutError") return { reason: "TIMEOUT" };
    if (/socket (?:connection was closed unexpectedly|hang up)|other side closed|premature close|network connection lost/i.test(message))
      return { reason: "连接中断" };
    if (!e.cause && /^(?:fetch failed|failed to fetch|terminated|network request failed)$/i.test(message))
      return { reason: "网络请求中断" };
    current = e.cause;
  }
}

/**
 * One budget per model step, shared across reconnects and new HTTP handshakes.
 * Never wrap a task, SDK tool loop, or writable CLI process in this retry scope.
 */
export class ModelRetryBudget {
  private used = 0;
  private readonly limit = 6;
  private scheduledMs = 0;
  private recovered = false;
  constructor(private readonly signal?: AbortSignal, private readonly onRetry?: RetryListener) {}

  async wait(error: unknown, phase: ModelRetryEvent["phase"]): Promise<void> {
    this.signal?.throwIfAborted();
    if (!this.recovered && hasFreshContext(error)) {
      this.recovered = true;
      this.onRetry?.({ phase, attempt: 1, limit: 1, delayMs: 0, reason: "网关拒绝思考签名，已保留工具回执并清理旧签名" });
      return;
    }
    const failure = retryableFailure(error);
    if (!failure) throw error;
    // Six waits total ~40s (31.8–47.8s with jitter) across the handshake
    // and stream. Never reconnect before Retry-After or sleep over 60s total.
    const remaining = 60_000 - this.scheduledMs;
    const after = failure.retryAfterMs ?? 0;
    if (this.used >= this.limit || remaining <= 0 || after > remaining) {
      const detail = after > remaining ? '服务端要求等待 ' + Math.ceil(after / 1000) + ' 秒，超过自动等待上限'
        : '已重试 ' + this.used + ' 次，仍未恢复';
      throw new ModelConnectionError('模型连接失败（' + failure.reason + '），' + detail + '。', { cause: error });
    }
    const baseDelay = Math.min(15_000, 800 * 2 ** this.used);
    const delayMs = Math.min(remaining, Math.ceil(Math.max(after, baseDelay * (0.8 + Math.random() * 0.4))));
    this.scheduledMs += delayMs;
    this.used++;
    this.onRetry?.({ phase, attempt: this.used, limit: this.limit, delayMs, reason: failure.reason });
    const stop = timing()?.retry();
    try { await sleep(delayMs, undefined, { signal: this.signal }); }
    finally { stop?.(); }
  }

  async run<T>(request: () => PromiseLike<T>): Promise<T> {
    for (;;) {
      this.signal?.throwIfAborted();
      try { return await request(); }
      catch (error) { await this.wait(error, "request"); }
    }
  }
}

/** Leave live text streaming enabled. On reconnect, suppress a repeated prefix even if token boundaries change. */
export class ReplayText {
  private shown = "";
  private matched = 0;
  private diverged = false;

  /** Consumers that apply step replacements can keep the published draft
   * intact until a divergent attempt finishes. Report activity without text. */
  constructor(private readonly onBufferedReplay?: () => void) {}

  restart() { this.matched = 0; }

  /** A partial answer can stay in the live event log, but must not enter the next model step. */
  get replacement(): string | undefined {
    return this.diverged || this.matched < this.shown.length ? this.shown.slice(0, this.matched) : undefined;
  }

  push(text: string) {
    const remaining = this.shown.length - this.matched;
    if (remaining > 0) {
      const length = Math.min(text.length, remaining);
      if (!this.shown.startsWith(text.slice(0, length), this.matched)) {
        // The new completion diverged. Keep its answer intact instead of splicing sentences.
        this.diverged = true;
        this.shown = this.shown.slice(0, this.matched) + text;
        this.matched = this.shown.length;
        if (!this.onBufferedReplay) return "\n\n" + this.shown;
        this.onBufferedReplay();
        return "";
      }
      this.matched += length;
      if (length === text.length) {
        if (length) this.onBufferedReplay?.();
        return "";
      }
      text = text.slice(length);
    }
    this.shown += text;
    this.matched = this.shown.length;
    if (this.diverged && this.onBufferedReplay) {
      if (text) this.onBufferedReplay();
      return "";
    }
    return text;
  }
}
