// Platform extends Anthropic Messages with opaque tool-turn metadata. The stock SDK
// discards unknown tool fields and rejects replay_state_delta. Keep this state
// within one LanguageModel adapter, never in history or the shared model pool.
interface Block {
  type: string;
  id?: string;
  thought_signature?: string;
  replay_state?: string;
  thinking?: string;
  signature?: string;
}

interface Turn {
  signatures: Map<string, string>;
  replay: string[];
}

function capture(block: Block, turn: Turn, turns: Map<string, Turn>) {
  if (block.type === "thinking" && block.replay_state) turn.replay.push(block.replay_state);
  if (block.type === "tool_use" && block.id) {
    if (block.thought_signature) turn.signatures.set(block.id, block.thought_signature);
    turns.set(block.id, turn);
  }
}

function restore(init: RequestInit | undefined, turns: Map<string, Turn>) {
  if (!turns.size || typeof init?.body !== "string") return init;
  const body = JSON.parse(init.body) as { messages?: { role: string; content: Block[] | string }[] };
  for (const { role, content } of body.messages ?? []) {
    if (role !== "assistant" || !Array.isArray(content)) continue;
    let turn: Turn | undefined;
    for (const block of content) {
      if (block.type !== "tool_use" || !block.id) continue;
      const saved = turns.get(block.id);
      if (!saved) continue;
      turn ??= saved;
      const signature = saved.signatures.get(block.id);
      if (signature) block.thought_signature = signature;
    }
    if (!turn?.replay.length) continue;
    const thinking = content.filter(block => block.type === "thinking");
    const missing: Block[] = [];
    turn.replay.forEach((token, index) => {
      if (thinking[index]) thinking[index].replay_state = token;
      else missing.push({ type: "thinking", thinking: "", replay_state: token });
    });
    content.unshift(...missing);
  }
  return { ...init, body: JSON.stringify(body) };
}

export function platformWire(send: typeof fetch): typeof fetch {
  const turns = new Map<string, Turn>();
  return async (url, init) => {
    const response = await send(url, restore(init, turns));
    if (!response.ok || !response.body) return response;
    const turn: Turn = { signatures: new Map(), replay: [] };
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const message = await response.json() as { content?: Block[] };
      for (const block of message.content ?? []) {
        capture(block, turn, turns);
        // A non-Anthropic model may omit this field. The SDK requires a string.
        if (block.type === "thinking") block.signature ??= "";
      }
      return Response.json(message);
    }
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    let outputTokens = 0;
    function frame(text: string): string {
      const data = text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      if (!data.trim()) return text;
      type Usage = { output_tokens?: number };
      let event: Block & { content_block?: Block; delta?: Block; message?: { usage?: Usage }; usage?: Usage };
      try { event = JSON.parse(data); } catch { return text; }
      // Some compatible providers emit out-of-band reasoning snapshots. These are
      // not content blocks, and must not become assistant text or break tool calls.
      if (event.type === "thinking") {
        capture(event, turn, turns);
        return "";
      }
      if (event.type === "message_start") outputTokens = event.message?.usage?.output_tokens ?? 0;
      if (event.type === "message_delta") {
        // Stop-only deltas can follow a usage update. Retain the last reported
        // count for the SDK; account balances always come from the platform.
        if (event.usage?.output_tokens == null) {
          event.usage = { ...event.usage, output_tokens: outputTokens };
          return "event: message_delta\ndata: " + JSON.stringify(event);
        }
        outputTokens = event.usage.output_tokens;
      }
      if (event.type === "content_block_start" && event.content_block) capture(event.content_block, turn, turns);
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
        }
      },
      flush(controller) {
        const output = frame(buffer + decoder.decode());
        if (output) controller.enqueue(encoder.encode(output + "\n\n"));
      }
    }));
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  };
}
