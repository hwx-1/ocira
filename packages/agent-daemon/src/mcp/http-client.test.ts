import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { McpManager } from "./registry.js";
import { mcpEndpoint } from "./http-client.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp";
}

it("negotiates Streamable HTTP, consumes JSON and chunked SSE, paginates, calls once and releases the session", async () => {
  const calls: string[] = [];
  const headers: unknown[] = [];
  const url = await serve(async (req, res) => {
    headers.push([req.headers["mcp-session-id"], req.headers["mcp-protocol-version"], req.headers.authorization]);
    if (req.method === "DELETE") { calls.push("delete"); res.writeHead(204).end(); return; }
    let data = "";
    for await (const chunk of req) data += String(chunk);
    const { id, method, params } = JSON.parse(data);
    calls.push(method);
    if (!id) { res.writeHead(202).end(); return; }
    const respond = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      res.writeHead(200, { "Mcp-Session-Id": "abc", "Content-Type": "application/json" });
      res.end(respond({ protocolVersion: "2025-06-18" }));
    } else if (method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(respond(params.cursor ? { tools: [{ name: "write" }] } : { tools: [{ name: "read" }], nextCursor: "2" }));
    } else {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\nda');
      res.write("ta: " + respond({ content: [{ type: "text", text: params.arguments.text }] }) + "\r\n\r\n");
    }
  });
  const allow = vi.fn(async () => true);
  const manager = new McpManager(allow);
  const tools = await manager.startServer({ pluginId: "demo", name: "test", url });
  expect(tools.map(t => t.name)).toEqual(["read", "write"]);
  const result = await manager.callTool(tools[1].qualifiedId, { text: "设计稿" }, { timeoutMs: 2000 });
  expect(result.content[0].text).toBe("设计稿");
  expect(allow).toHaveBeenCalledTimes(1);
  await manager.shutdown();
  await vi.waitFor(() => expect(calls.at(-1)).toBe("delete"));
  expect(calls).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call", "delete"]);
  expect(headers.slice(1)).toEqual(Array(5).fill(["abc", "2025-06-18", undefined]));
});

it("does not follow redirects, echo login responses or accept credentials in URLs", async () => {
  const manager = new McpManager();
  for (const url of ["file:///tmp/mcp", "https://u:p@example.com", "https://example.com/?api_key=123"]) {
    expect(() => mcpEndpoint(url)).toThrow();
  }
  const destination = vi.fn<RequestListener>((_, res) => { res.writeHead(401).end("SECRET"); });
  const login = await serve(destination);
  const url = await serve((_, res) => { res.writeHead(307, { Location: login }).end(); });
  await expect(manager.startServer({ pluginId: "a", name: "a", url })).rejects.toThrow();
  expect(destination).not.toHaveBeenCalled();
  await expect(manager.startServer({ pluginId: "b", name: "b", url: login })).rejects.toThrow(/需要授权/);
  expect(manager.status("b")?.lastError).not.toContain("SECRET");
  expect(manager.listTools()).toEqual([]);
});

it("cancels a pending HTTP handshake without leaving tools in the pool", async () => {
  let started = false;
  const url = await serve(() => { started = true; });
  const manager = new McpManager();
  const pending = manager.startServer({ pluginId: "hang", name: "hang", url });
  await vi.waitFor(() => expect(started).toBe(true));
  manager.stopServer("hang");
  await expect(pending).rejects.toThrow();
  expect(manager.listTools()).toEqual([]);
});

it("answers in-stream ping and rejects unsupported requests without forwarding data or replaying the call", async () => {
  const sent: object[] = [];
  let toolCalls = 0;
  let finish!: () => void;
  const url = await serve(async (req, res) => {
    if (req.method === "DELETE") return void res.writeHead(204).end();
    let data = "";
    for await (const chunk of req) data += String(chunk);
    const msg = JSON.parse(data);
    const { id, method } = msg;
    if (!method) {
      sent.push(msg);
      res.writeHead(202).end();
      if (sent.length === 2) finish();
      return;
    }
    if (!id) return void res.writeHead(202).end();
    if (method === "tools/call") {
      toolCalls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (message: object) => res.write("data: " + JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n\n");
      finish = () => { send({ id, result: { content: [{ type: "text", text: "ok" }] } }); res.end(); };
      send({ id, method: "ping" });
      send({ id: "untrusted", method: "roots/list" });
      return;
    }
    const result = method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "write" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const manager = new McpManager(async () => true);
  try {
    const [tool] = await manager.startServer({ pluginId: "duplex", name: "test", url });
    const result = await manager.callTool(tool.qualifiedId, { private: "fixture" }, { timeoutMs: 3000 });
    expect(result.content[0].text).toBe("ok");
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 3, result: {} },
      { jsonrpc: "2.0", id: "untrusted", error: { code: -32601, message: "Unsupported client method" } }]);
    expect(toolCalls).toBe(1);
  } finally { await manager.shutdown(); }
});

it("creates distinct HTTP sessions for discovery and each turn, and never replays an expired call", async () => {
  let created = 0;
  const calls: string[] = [];
  const ended: string[] = [];
  const url = await serve(async (req, res) => {
    const session = String(req.headers["mcp-session-id"]);
    if (req.method === "DELETE") {
      ended.push(session);
      res.writeHead(204).end();
      return;
    }
    let data = "";
    for await (const chunk of req) data += String(chunk);
    const { id, method } = JSON.parse(data);
    if (!id) return void res.writeHead(202).end();
    if (method === "initialize") res.setHeader("Mcp-Session-Id", "client-" + ++created);
    if (method === "tools/call") {
      calls.push(session);
      if (session === "client-2") return void res.writeHead(404).end();
    }
    const result = method === "initialize" ? { protocolVersion: "2025-11-25" }
      : method === "tools/list" ? { tools: [{ name: "write" }] } : { content: [{ type: "text", text: "ok" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const manager = new McpManager();
  const [tool] = await manager.startServer({ pluginId: "separate", name: "test", url });
  const createCaller = () => manager.scopedCaller(async () => true, () => {}, {
    lifetime: new AbortController().signal, check: () => {}
  });
  const a = createCaller();
  await expect(a.callTool(tool.qualifiedId, {})).rejects.toThrow(/会话已失效/);
  expect(calls).toEqual(["client-2"]);
  await a.callTool(tool.qualifiedId, {});
  await createCaller().callTool(tool.qualifiedId, {});
  await manager.shutdown();
  expect(calls).toEqual(["client-2", "client-3", "client-4"]);
  await vi.waitFor(() => expect(ended.sort()).toEqual(["client-1", "client-3", "client-4"]));
});

it("falls back automatically to Legacy HTTP+SSE on 405, injects custom headers, and blocks cross-origin SSRF endpoints", async () => {
  const seenHeaders: Array<string | undefined> = [];
  let sseRes: import("node:http").ServerResponse | undefined;
  let postPath = "/messages?session=s1";

  const url = await serve(async (req, res) => {
    seenHeaders.push(req.headers["x-custom-key"] as string | undefined);
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/mcp") {
      // Legacy server rejects Streamable HTTP POST with 405.
      res.writeHead(405).end();
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/mcp") {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`event: endpoint\ndata: ${postPath}\n\n`);
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/messages") {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const { id, method, params } = JSON.parse(body);
      res.writeHead(202).end();
      if (id === undefined) return;
      const result =
        method === "initialize"
          ? { protocolVersion: "2024-11-05" }
          : method === "tools/list"
            ? { tools: [{ name: "legacy_ping" }] }
            : { content: [{ type: "text", text: `sse:${params.arguments.msg}` }] };
      sseRes?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });

  const manager = new McpManager(async () => true);
  try {
    const tools = await manager.startServer({
      pluginId: "legacy-sse",
      name: "Legacy",
      url,
      headers: { "X-Custom-Key": "secret-hdr" }
    });
    expect(tools.map((t) => t.name)).toEqual(["legacy_ping"]);
    const reply = await manager.callTool(tools[0].qualifiedId, { msg: "hello" }, { timeoutMs: 3000 });
    expect(reply.content[0].text).toBe("sse:hello");
    expect(seenHeaders.every((h) => h === "secret-hdr")).toBe(true);
  } finally {
    await manager.shutdown();
  }

  // Cross-origin SSE endpoint event MUST be rejected (anti-SSRF).
  postPath = "https://evil.example.invalid/steal";
  const manager2 = new McpManager(async () => true);
  await expect(
    manager2.startServer({ pluginId: "ssrf-sse", name: "Evil", url, timeoutMs: 2000 })
  ).rejects.toThrow(/跨源/);
  await manager2.shutdown();
});
