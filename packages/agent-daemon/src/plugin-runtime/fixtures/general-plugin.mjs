import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
function send(message) {
  process.stdout.write(`${JSON.stringify({ protocol: 1, ...message })}\n`);
}
function callHost(method, params, prefix = "capability", correlationId) {
  const id = `child-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method: `${prefix}.${method}`, params, correlationId });
  });
}
const pending = new Map();

rl.on("line", async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && message.method === undefined) {
    const waiter = pending.get(String(message.id));
    if (!waiter) return;
    pending.delete(String(message.id));
    if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else waiter.resolve(message.result);
    return;
  }
  if (!message.id || !message.method) return;
  try {
    let result;
    if (message.method === "plugin.hello") result = { ok: true, protocol: 1 };
    else if (message.method === "plugin.shutdown") {
      send({ id: message.id, result: { ok: true } });
      setTimeout(() => process.exit(0), 10);
      return;
    } else if (message.method === "plugin.tools.list") {
      result = {
        tools: [{
          name: "echo",
          description: "General plugin echo",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false
          }
        }]
      };
    } else if (message.method === "plugin.tool.call" && message.params.name === "host") {
      const { method, input, token } = message.params.args;
      result = method === "token" ? message.correlationId :
        await callHost(method, input, "capability", token ?? message.correlationId);
    } else if (message.method === "plugin.tool.call") {
      const params = message.params ?? {};
      if (params.name !== "echo") throw new Error(`unknown tool ${params.name}`);
      result = {
        content: [{ type: "text", text: String(params.args?.text ?? "") }],
        taskId: params.taskId
      };
    } else if (message.method === "test.register") {
      result = await callHost("tools", message.params, "register");
    } else if (message.method === "test.read") {
      result = await callHost("fs.readFile", message.params);
    } else {
      throw new Error(`unknown method ${message.method}`);
    }
    send({ id: message.id, result });
  } catch (error) {
    send({ id: message.id, error: { code: "INTERNAL_ERROR", message: String(error?.message ?? error) } });
  }
});
