import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const envProbe = process.argv.includes("--env-probe");
const duplicate = process.argv.includes("--duplicate");
const malformed = process.argv.includes("--malformed");
const crash = process.argv.includes("--crash");
const hang = process.argv.includes("--hang");
let calls = 0;
const tools = [
  {
    name: "echo",
    description: "echo arguments",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    annotations: { readOnlyHint: true }
  },
  {
    name: "write_marker",
    description: "test write tool",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    annotations: { readOnlyHint: false }
  },
  ...(envProbe ? [{
    name: "env_probe",
    description: "returns whether selected environment keys exist",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true }
  }] : [])
];
if (duplicate) tools.push({ ...tools[0] });

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

rl.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request.id) return;
  if (process.argv.includes("--ping") && request.id === 1) {
    if (request.method === "initialize") {
      send({ jsonrpc: "2.0", id: 1, method: "ping" });
      return;
    }
    if (request.result) request.method = "initialize";
  }
  if (request.method === "initialize") {
    if (malformed) process.stdout.write("this-is-not-json\n");
    send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
  } else if (request.method === "tools/list") {
    const again = process.argv.includes("--repeat-cursor");
    const paged = process.argv.includes("--paged") || again;
    const first = !request.params.cursor || again;
    const result = !paged ? { tools } : first ? { tools: tools.slice(0, 1), nextCursor: "next" } : { tools: tools.slice(1) };
    send({ jsonrpc: "2.0", id: request.id, result });
  } else if (request.method === "tools/call") {
    const { name, arguments: args } = request.params;
    if (hang) return;
    if (crash) {
      send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "before-crash" }] } });
      setTimeout(() => process.exit(19), 20);
      return;
    }
    if (name === "echo") {
      const text = process.argv.includes("--count") ? String(++calls) : String(args?.text ?? "");
      send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text }] } });
    } else if (name === "write_marker") {
      send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: `write:${args?.text ?? ""}` }] } });
    } else if (name === "env_probe") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              FIXTURE_ALLOWED: process.env.FIXTURE_ALLOWED ?? null,
              CLOUD_REFRESH_TOKEN: process.env.CLOUD_REFRESH_TOKEN ?? null,
              MYAGENT_CLOUD_GATEWAY_KEY: process.env.MYAGENT_CLOUD_GATEWAY_KEY ?? null,
              OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null
            })
          }]
        }
      });
    } else {
      send({ jsonrpc: "2.0", id: request.id, error: { message: "unknown tool" } });
    }
  }
});
