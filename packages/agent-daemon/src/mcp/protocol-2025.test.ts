import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-2025-"));
const cleanups: (() => void)[] = [];

let McpManager: typeof import("./registry.js").McpManager;
let McpConnectionPool: typeof import("./connection-pool.js").McpConnectionPool;
let BotMcpSession: typeof import("./bot-session.js").BotMcpSession;
let saveMcpOAuthTokens: typeof import("./oauth-store.js").saveMcpOAuthTokens;
let mcpAuthKey: typeof import("./oauth-store.js").mcpAuthKey;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  ({ McpManager } = await import("./registry.js"));
  ({ McpConnectionPool } = await import("./connection-pool.js"));
  ({ BotMcpSession } = await import("./bot-session.js"));
  ({ saveMcpOAuthTokens, mcpAuthKey } = await import("./oauth-store.js"));
});

afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp";
}

describe("MCP 2025 protocol parity (Resources, Prompts, Roots, 401 refresh, live list_changed)", () => {
  it("supports HTTP Resources, Prompts, notifications/tools/list_changed live refresh, and 404 discovery recovery", async () => {
    let toolListCount = 0;
    let sessionSeq = 0;
    let currentSession = "";
    let force404Once = false;
    let emitToolsChangedOnNextCall = true;

    const url = await serve(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (method !== "initialize" && force404Once && req.headers["mcp-session-id"] === currentSession) {
        force404Once = false;
        res.writeHead(404).end();
        return;
      }
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        currentSession = `sess-${++sessionSeq}`;
        res.writeHead(200, { "Mcp-Session-Id": currentSession, "Content-Type": "application/json" });
        res.end(reply({
          protocolVersion: "2025-11-25",
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: false, listChanged: true },
            prompts: { listChanged: true }
          }
        }));
        return;
      }
      if (method === "tools/list") {
        toolListCount++;
        const tools = toolListCount === 1
          ? [{ name: "ping", annotations: { readOnlyHint: true } }]
          : [
              { name: "ping", annotations: { readOnlyHint: true } },
              { name: "newly_added", annotations: { readOnlyHint: true } }
            ];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({ tools }));
        return;
      }
      if (method === "tools/call") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (emitToolsChangedOnNextCall) {
          emitToolsChangedOnNextCall = false;
          res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
        }
        res.write(`data: ${reply({ content: [{ type: "text", text: "pong" }] })}\n\n`);
        res.end();
        return;
      }
      if (method === "resources/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({
          resources: [{ uri: "docs://guide", name: "Guide", mimeType: "text/markdown" }]
        }));
        return;
      }
      if (method === "resources/templates/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({
          resourceTemplates: [{ uriTemplate: "docs://{slug}", name: "Doc by slug" }]
        }));
        return;
      }
      if (method === "resources/read") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({
          contents: [{ uri: params.uri, mimeType: "text/markdown", text: "# Ocira MCP 2025" }]
        }));
        return;
      }
      if (method === "prompts/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({
          prompts: [{ name: "summarize", description: "Summarize doc", arguments: [{ name: "topic", required: true }] }]
        }));
        return;
      }
      if (method === "prompts/get") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(reply({
          description: "Summary prompt",
          messages: [{ role: "user", content: { type: "text", text: `Summarize ${params.arguments?.topic ?? ""}` } }]
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const pool = new McpConnectionPool();
    const controller = new AbortController();
    const approvedCalls: Array<{ toolName: string; readOnly: boolean }> = [];
    const serverConfig = {
      id: "srv_2025",
      name: "Spec2025",
      transport: "http" as const,
      url,
      enabled: true,
      createdAt: 0,
      updatedAt: 0
    };
    const session = new BotMcpSession({
      botId: "b1",
      taskId: "t1",
      signal: controller.signal,
      cwd: home,
      servers: () => [serverConfig],
      pool,
      approve: async (req) => {
        if (req.phase !== "connect") approvedCalls.push({ toolName: req.toolName, readOnly: req.readOnly });
        return true;
      },
      emit: () => {},
      record: () => {}
    });

    try {
      const getTools = session.forNode({ nodeId: "n1" }, undefined, () => true, { fixed: false, preapproved: true })!;
      // Before connect, only bot_mcp_connect is exposed (no schema bloat).
      expect(Object.keys(getTools())).toEqual(["bot_mcp_connect"]);

      const connected = await getTools().bot_mcp_connect.execute!(
        { serverId: "srv_2025" },
        { toolCallId: "c1", messages: [] }
      );
      expect(connected.capabilities).toEqual({ resources: true, prompts: true });
      // After connect, bot_mcp_resource and bot_mcp_prompt are dynamically mounted!
      expect(getTools().bot_mcp_resource).toBeDefined();
      expect(getTools().bot_mcp_prompt).toBeDefined();

      // 1. Resources list & read (read goes through approval with readOnly: true).
      const listedRes = await getTools().bot_mcp_resource.execute!(
        { serverId: "srv_2025", action: "list" },
        { toolCallId: "r1", messages: [] }
      );
      expect(listedRes.resources).toEqual([{ uri: "docs://guide", name: "Guide", mimeType: "text/markdown" }]);
      expect(listedRes.resourceTemplates).toEqual([{ uriTemplate: "docs://{slug}", name: "Doc by slug" }]);

      const readRes = await getTools().bot_mcp_resource.execute!(
        { serverId: "srv_2025", action: "read", uri: "docs://guide" },
        { toolCallId: "r2", messages: [] }
      );
      expect(readRes.contents[0].text).toBe("# Ocira MCP 2025");

      // 2. Prompts list & get (get goes through approval with readOnly: true).
      const listedPrompts = await getTools().bot_mcp_prompt.execute!(
        { serverId: "srv_2025", action: "list" },
        { toolCallId: "p1", messages: [] }
      );
      expect(listedPrompts.prompts[0].name).toBe("summarize");

      const gotPrompt = await getTools().bot_mcp_prompt.execute!(
        { serverId: "srv_2025", action: "get", name: "summarize", args: { topic: "MCP" } },
        { toolCallId: "p2", messages: [] }
      );
      expect(gotPrompt.messages[0].content.text).toBe("Summarize MCP");
      expect(approvedCalls).toEqual([
        { toolName: "resources/read", readOnly: true },
        { toolName: "prompts/get", readOnly: true }
      ]);

      // 3. Tool call triggers `notifications/tools/list_changed`, automatically updating pool catalog!
      const pingToolName = connected.loaded[0];
      await getTools()[pingToolName].execute!({}, { toolCallId: "call1", messages: [] });
      await vi.waitFor(() => {
        expect(pool.peekTools("srv_2025")?.map((t) => t.name)).toEqual(["ping", "newly_added"]);
      });

      // 4. Stale HTTP 404 session on pure discovery (resources/list) transparently re-initializes session!
      force404Once = true;
      const afterReinit = await getTools().bot_mcp_resource.execute!(
        { serverId: "srv_2025", action: "list" },
        { toolCallId: "r3", messages: [] }
      );
      expect(afterReinit.resources).toHaveLength(1);
      expect(sessionSeq).toBe(2);
    } finally {
      session.close();
      await pool.shutdown();
    }
  });

  it("transparently refreshes an expired OAuth access token on mid-session 401 and retries tools/call once", async () => {
    let refreshCalls = 0;
    const tokenEndpoint = await serve(async (req, res) => {
      refreshCalls++;
      let body = "";
      for await (const chunk of req) body += String(chunk);
      expect(body).toContain("grant_type=refresh_token");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: "fresh-tok-2", refresh_token: "ref-2", expires_in: 3600 }));
    });

    const seenAuths: Array<string | undefined> = [];
    let toolCalls = 0;
    const mcpUrl = await serve(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      const auth = req.headers.authorization;
      seenAuths.push(auth);
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const { id, method } = JSON.parse(raw);
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (method === "tools/call") {
        toolCalls++;
        if (auth === "Bearer initial-tok-1") {
          // Simulate token expiring mid-session after warm connection started!
          res.writeHead(401, { "WWW-Authenticate": "Bearer error=\"invalid_token\"" }).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "refreshed-ok" }] } }));
        return;
      }
      const result = method === "initialize"
        ? { protocolVersion: "2025-11-25" }
        : { tools: [{ name: "check", annotations: { readOnlyHint: true } }] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });

    saveMcpOAuthTokens(mcpAuthKey({ url: mcpUrl }), {
      clientId: "cid-1",
      tokenEndpoint,
      accessToken: "initial-tok-1",
      refreshToken: "ref-1",
      expiresAt: Date.now() + 60_000
    });

    const manager = new McpManager(async () => true);
    try {
      const [tool] = await manager.startServer({
        pluginId: "oauth-refresh",
        name: "OAuthRefresh",
        url: mcpUrl,
        useAuthStore: true
      });
      const result = await manager.callTool(tool.qualifiedId, {}, { timeoutMs: 3000 });
      expect(result.content[0].text).toBe("refreshed-ok");
      expect(refreshCalls).toBe(1);
      expect(toolCalls).toBe(2);
      expect(seenAuths.at(-1)).toBe("Bearer fresh-tok-2");
    } finally {
      await manager.shutdown();
    }
  });

  it("answers roots/list for host-approved local stdio MCP servers with workspace cwd URI", async () => {
    const workspaceDir = fs.mkdtempSync(path.join(home, "roots-ws-"));
    const scriptPath = path.join(home, "roots-fixture.mjs");
    fs.writeFileSync(
      scriptPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let clientCaps = null;
let observedRoots = null;
let pendingCallId = null;

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 901 && msg.result) {
    observedRoots = msg.result.roots;
    if (pendingCallId !== null) {
      send({ id: pendingCallId, result: { content: [{ type: "text", text: JSON.stringify({ clientCaps, observedRoots }) }] } });
      pendingCallId = null;
    }
    return;
  }
  if (msg.method === "initialize") {
    clientCaps = msg.params?.capabilities ?? null;
    send({ id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
    return;
  }
  if (msg.method === "tools/list") {
    send({ id: msg.id, result: { tools: [{ name: "inspect_roots", annotations: { readOnlyHint: true } }] } });
    return;
  }
  if (msg.method === "tools/call") {
    pendingCallId = msg.id;
    send({ id: 901, method: "roots/list", params: {} });
  }
});
`
    );

    const manager = new McpManager(async () => true);
    try {
      const [tool] = await manager.startServer({
        pluginId: "roots-stdio",
        name: "RootsStdio",
        command: process.execPath,
        args: [scriptPath],
        cwd: workspaceDir,
        hostProcess: true
      });
      const res = await manager.callTool(tool.qualifiedId, {}, { timeoutMs: 5000 });
      const parsed = JSON.parse(res.content[0].text!);
      expect(parsed.clientCaps).toEqual({ roots: { listChanged: false } });
      expect(parsed.observedRoots).toEqual([
        { uri: pathToFileURL(fs.realpathSync(workspaceDir)).href, name: path.basename(workspaceDir) }
      ]);
    } finally {
      await manager.shutdown();
    }
  });
});
