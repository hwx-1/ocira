import { GeminiSignatureRejectedError } from "../model-retry.js";

// Platform extends Anthropic Messages with opaque tool-turn metadata. The stock SDK
// discards unknown tool fields and rejects replay_state_delta. Keep this state
// within one LanguageModel adapter, never in history or the shared model pool.
interface Block {
  type: string;
  id?: string;
  tool_use_id?: string;
  thought_signature?: string;
  replay_state?: string;
  thinking?: string;
  signature?: string;
}

interface Turn {
  signatures: Map<string, string | undefined>;
  replay: string[];
}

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

function capture(block: Block, turn: Turn) {
  if (block.type === "thinking" && block.replay_state) turn.replay.push(block.replay_state);
  if (block.type === "tool_use" && block.id) turn.signatures.set(block.id, block.thought_signature);
}

type Message = { role: string; content: Block[] | string };
type Turns = Map<string, Turn[]>;

// Parallel tools finish in arbitrary order. Only reorder a complete matching
// set of receipts. Keep any other user content in its original position.
function orderResults(calls: Block[], next?: Message) {
  if (calls.length < 2 || next?.role !== "user" || !Array.isArray(next.content)) return;
  const results = next.content.filter(block => block.type === "tool_result");
  const byId = new Map(results.map(result => [result.tool_use_id, result]));
  if (results.length !== calls.length || byId.size !== calls.length ||
      new Set(calls.map(call => call.id)).size !== calls.length ||
      !calls.every(call => call.id && byId.has(call.id))) return;
  let index = 0;
  next.content = next.content.map(block => block.type === "tool_result" ? byId.get(calls[index++].id)! : block);
}

function restore(init: RequestInit | undefined, turns: Turns) {
  if (!turns.size || typeof init?.body !== "string") return { request: init, signedGemini: false };
  const body = JSON.parse(init.body) as { model?: string; messages?: Message[] };
  const messages = body.messages ?? [];
  const gemini = /(?:^|[/.:_-])gemini(?:$|[/.:_-])/i.test(body.model ?? "");
  let signedGemini = false;
  // A provider can reuse an ID in later steps. Match from the tail because
  // context compaction can drop the oldest turns before continuation.
  const seen = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i];
    if (role !== "assistant" || !Array.isArray(content)) continue;
    let turn: Turn | undefined;
    const calls = content.filter(block => block.type === "tool_use");
    for (const block of calls) {
      if (!block.id) continue;
      const offset = (seen.get(block.id) ?? 0) + 1;
      seen.set(block.id, offset);
      const saved = turns.get(block.id)?.at(-offset);
      if (!saved) continue;
      turn ??= saved;
      const signature = saved.signatures.get(block.id);
      if (signature) {
        block.thought_signature = signature;
        if (gemini) signedGemini = true;
      }
    }
    if (gemini && turn) orderResults(calls, messages[i + 1]);
    if (!turn?.replay.length) continue;
    const thinking = content.filter(block => block.type === "thinking");
    const missing: Block[] = [];
    turn.replay.forEach((token, index) => {
      if (thinking[index]) thinking[index].replay_state = token;
      else missing.push({ type: "thinking", thinking: "", replay_state: token });
    });
    content.unshift(...missing);
  }
  return { request: { ...init, body: JSON.stringify(body) }, signedGemini };
}

/** Normalize Anthropic Messages SSE at the model boundary. Only Platform
 * connections use the private request/replay extensions. */
export function platformWire(platformFetch?: typeof fetch): typeof fetch {
  const turns: Turns = new Map();
  function commit(turn: Turn) {
    for (const id of turn.signatures.keys()) {
      const history = turns.get(id) ?? [];
      history.push(turn);
      turns.set(id, history);
    }
  }
  return async (url, init) => {
    const { request, signedGemini } = restore(init, turns);
    const response = await (platformFetch ?? fetch)(url, request);
    // Vertex via a Messages gateway can reject a valid signature intermittently.
    // Leave retry, cancellation and progress to the per-step budget below the
    // tool executor. Never drop a signature or change the original tool input.
    if (signedGemini && response.status === 400) {
      const data = await response.clone().json().catch(() => null) as { error?: { message?: string } } | null;
      if (typeof data?.error?.message === "string" && /\bCorrupted thought signature\b/i.test(data.error.message)) {
        void response.body?.cancel().catch(() => undefined);
        throw new GeminiSignatureRejectedError();
      }
    }
    if (!response.ok || !response.body) return response;
    const turn: Turn = { signatures: new Map(), replay: [] };
    if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      if (!platformFetch) return response;
      const message = await response.json() as { content?: Block[] };
      for (const block of message.content ?? []) {
        capture(block, turn);
        // A non-Anthropic model may omit this field. The SDK requires a string.
        if (block.type === "thinking") block.signature ??= "";
      }
      commit(turn);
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
        if (platformFetch) commit(turn);
      }
      const normalized = normalizeSignature(event, text);
      if (normalized !== undefined) return normalized;
      // Python Messages.stream() emits convenience events in addition to the
      // original content_block_delta. Keep the originals exactly once. Unknown
      // events and provider errors still go through the SDK's validation.
      if (event.type === "thinking") {
        if (platformFetch) capture(event, turn);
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
      if (!platformFetch) return text;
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
