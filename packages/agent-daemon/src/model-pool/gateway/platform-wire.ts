import { GeminiSignatureRejectedError } from "../model-retry.js";

import { capture, isGeminiModel, PlatformReplay, type Block, type Turn } from "./platform-replay.js";

type Usage = { output_tokens?: number };
type StreamEvent = Block & {
  index?: number;
  content_block?: Block;
  delta?: { type?: string; replay_state?: string; stop_reason?: string | null };
  message?: { usage?: Usage };
  usage?: Usage;
};

// Some Messages gateways send a top-level signature alongside (or instead of)
// the SDK's signature_delta. Hold only the open block's fallback until its stop,
// so a native delta wins in either order. Never attach it to another block.
function createSignatureNormalizer() {
  let open: { index: number; initial?: string; fallback?: string } | undefined;
  return (event: StreamEvent, text: string): string | undefined => {
    if (event.type === "message_start" || event.type === "message_stop") open = undefined;
    if (event.type === "content_block_start") {
      open = event.content_block?.type === "thinking" && typeof event.index === "number"
        ? { index: event.index, initial: event.content_block.thinking } : undefined;
    }
    if (event.type === "signature" && typeof event.signature === "string") {
      if (open && (event.index === undefined || event.index === open.index)) open.fallback = event.signature;
      return "";
    }
    if (!open || event.index !== open.index) return;
    if (event.type === "content_block_delta" && event.delta?.type === "thinking_delta") open.initial = undefined;
    const native = event.type === "content_block_delta" && event.delta?.type === "signature_delta";
    if (!native && event.type !== "content_block_stop") return;
    const { index, initial, fallback } = open;
    open = undefined;
    if (!native && !fallback) return;
    const frame = (delta: object) => "event: content_block_delta\ndata: " +
      JSON.stringify({ type: "content_block_delta", index, delta }) + "\n\n";
    // The SDK needs a reasoning part even when the signed thinking block is empty.
    const start = initial === undefined ? "" : frame({ type: "thinking_delta", thinking: initial });
    return start + (native ? "" : frame({ type: "signature_delta", signature: fallback })) + text;
  };
}

// Only inspect the error envelope. A gateway may echo the whole request,
// including text from the user or a tool that mentions this error.
function signatureRejected(body: string): boolean {
  const phrase = /\bCorrupted thought signature\b/iu;
  try {
    const envelope = JSON.parse(body);
    const error = envelope?.error ?? envelope;
    const message = typeof error === "string" ? error : error?.message ?? error?.detail;
    return typeof message === "string" && phrase.test(message);
  } catch {
    return /^(?:HTTP\s+400[\s:.-]*)?(?:Bad Request[\s:.-]*)?Corrupted thought signature\b/iu.test(body.trim());
  }
}

/** Normalize Messages SSE for every endpoint. Only adapters which receive
 * private extensions carry transient replay state across tool calls. */
export function platformWire(platformFetch?: typeof fetch, model?: string): typeof fetch {
  const replay = new PlatformReplay();
  const extensions = !!platformFetch || isGeminiModel(model);
  return async (url, init) => {
    const { request, signed } = replay.restore(init, model);
    const response = await (platformFetch ?? fetch)(url, request);
    if (signed.size && response.status === 400) {
      const error = await response.clone().text().catch(() => "");
      if (signatureRejected(error)) {
        // A 400 cannot identify the corrupt member of a parallel history.
        // Discard only metadata used on this request, never later turns.
        for (const turn of signed) {
          turn.rejected = true;
          turn.replay.length = 0;
          for (const id of turn.signatures.keys()) turn.signatures.set(id, undefined);
        }
        void response.body?.cancel().catch(() => undefined);
        throw new GeminiSignatureRejectedError(true);
      }
    }
    if (!response.ok || !response.body) return response;
    const turn: Turn = { signatures: new Map(), replay: [] };
    if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      if (!extensions) return response;
      const message = await response.json() as { content?: Block[] };
      for (const block of message.content ?? []) {
        capture(block, turn);
        // A non-Anthropic model may omit this field. The SDK requires a string.
        if (block.type === "thinking") block.signature ??= "";
      }
      replay.commit(turn);
      return Response.json(message);
    }
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const normalizeSignature = createSignatureNormalizer();
    let buffer = "";
    let outputTokens = 0;
    let stopReason: string | undefined;
    let stopped = false;
    function frame(text: string): string {
      const data = text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      if (!data.trim()) return text;
      let event: StreamEvent;
      try { event = JSON.parse(data); } catch { return text; }
      if (!event || typeof event !== "object") return text;
      if (event.type === "message_stop") {
        stopped = true;
        // Incomplete attempts have no executed calls and must not shadow a
        // previously committed signature when the transport reconnects.
        if (extensions) replay.commit(turn);
      }
      const normalized = normalizeSignature(event, text);
      if (normalized !== undefined) return normalized;
      // Python Messages.stream() emits convenience events in addition to the
      // original content_block_delta. Keep the originals exactly once. Unknown
      // events and provider errors still go through the SDK's validation.
      if (event.type === "thinking.snapshot" || event.type === "text.snapshot" ||
          event.type === "input_json.snapshot") return "";
      if (event.type === "thinking") {
        if (extensions) capture(event, turn);
        return "";
      }
      if ("snapshot" in event && ["text", "input_json", "citation"].includes(event.type)) return "";
      if (event.type === "message_start") {
        outputTokens = event.message?.usage?.output_tokens ?? 0;
        stopReason = undefined;
      }
      if (event.type === "message_delta") {
        // The SDK overwrites both fields on every delta. A usage-only frame
        // can precede OR follow tool_use. Usage is cumulative, never additive.
        if (event.delta != null && (typeof event.delta !== "object" || Array.isArray(event.delta))) return text;
        if (event.usage != null && (typeof event.usage !== "object" || Array.isArray(event.usage))) return text;
        if (event.delta?.stop_reason != null) stopReason = event.delta.stop_reason;
        if (event.usage?.output_tokens != null) outputTokens = event.usage.output_tokens;
        if (event.delta?.stop_reason != null && event.usage?.output_tokens != null) return text;
        if (event.delta == null && event.usage?.output_tokens != null) event.delta = {};
        if (event.delta && event.delta.stop_reason == null && stopReason) event.delta.stop_reason = stopReason;
        if (event.usage?.output_tokens == null) event.usage = { ...event.usage, output_tokens: outputTokens };
        return "event: message_delta\ndata: " + JSON.stringify(event);
      }
      if (!extensions) return text;
      if (event.type === "content_block_start" && event.content_block) capture(event.content_block, turn);
      if (event.type === "content_block_delta" && event.delta?.type === "replay_state_delta") {
        if (event.delta.replay_state) turn.replay.push(event.delta.replay_state);
        return "";
      }
      return text;
    }
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const frames = (buffer + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        for (const value of frames) {
          const output = frame(value);
          if (output) controller.enqueue(encoder.encode(output + "\n\n"));
          // Messages ends at message_stop. Some gateways keep the HTTP body
          // open afterwards, which would make the retry layer replay a finished turn.
          if (stopped) {
            controller.terminate();
            return;
          }
        }
      },
      flush(controller) {
        const output = frame(buffer + decoder.decode());
        if (output) controller.enqueue(encoder.encode(output + "\n\n"));
      }
    }));
    const headers = new Headers(platformFetch ? { "Content-Type": "text/event-stream" } : response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  };
}
