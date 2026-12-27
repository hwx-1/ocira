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
