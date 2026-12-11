import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
function send(message) { process.stdout.write(`${JSON.stringify({ protocol: 1, ...message })}\n`); }

rl.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request.id) return;
  if (request.method === "provider.hello") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocol: 1, ok: true } });
  } else if (request.method === "models.list") {
    send({ id: request.id, result: { models: [{ id: "mock-provider-model", displayName: "Mock Provider", capabilities: ["tool_use", "coding"] }] } });
  } else if (request.method === "provider.probe") {
    send({ id: request.id, result: { ok: true, latencyMs: 1, models: [] } });
  } else if (request.method === "generate.stream") {
    const requestId = request.params.requestId;
    if (request.params.messages?.[0]?.content === "crash") {
      setTimeout(() => process.exit(19), 10);
      return;
    }
    send({ id: request.id, event: { type: "text-delta", text: "provider-ok" } });
    if (request.params.tools?.length) {
      send({ id: request.id, event: { type: "tool-call", id: "call-1", name: request.params.tools[0].name, arguments: "{\"text\":\"x\"}" } });
    }
    send({ id: request.id, event: { type: "usage", usage: { inputTokens: 3, outputTokens: 5 } } });
    send({ id: request.id, event: { type: "finish", finishReason: "stop" } });
    send({ id: request.id, result: { requestId, usage: { inputTokens: 3, outputTokens: 5 } } });
  } else if (request.method === "generate.cancel") {
    send({ id: request.id, result: { cancelled: true } });
  } else if (request.method === "provider.shutdown") {
    send({ id: request.id, result: { ok: true } });
    setTimeout(() => process.exit(0), 10);
  } else {
    send({ id: request.id, error: { code: "UNKNOWN_METHOD", message: request.method } });
  }
});
