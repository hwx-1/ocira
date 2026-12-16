// Runs the actual ArkTS transport + web adapter, replacing only the SDK
// boundary. This does NOT validate TLS, ArkTS compilation or RCP on a device.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import { buildSync } from "esbuild";

const bundled = buildSync({
  stdin: {
    contents: `
      export { Transport } from "../entry/src/main/ets/bridge/Transport.ets";
      export { fetch } from "./src/transport.ts";
      export { invoke } from "./src/bridge.ts";
    `,
    resolveDir: fileURLToPath(new URL("..", import.meta.url))
  },
  bundle: true, loader: { ".ets": "ts" }, format: "cjs", external: ["@kit.*"], write: false
}).outputFiles[0].text;

const base = "https://relay.hwxzi.top/v1";
const chat = base + "/ai/chat/completions";
const options = {
  method: "POST", headers: { Accept: "text/event-stream", Authorization: "Bearer test-session" }, body: "{}"
};
const bytes = text => new TextEncoder().encode(text).buffer;

function harness(t, send) {
  const sessions = [];
  const events = [];
  const kits = {
    "@kit.ArkTS": {
      url: { URL: { parseURL: value => new URL(value) } },
      util: { Base64Helper: class { encodeToStringSync(data) { return Buffer.from(data).toString("base64"); } } }
    },
    "@kit.RemoteCommunicationKit": {
      rcp: {
        Request: class {
          constructor(url, method, headers, body) { Object.assign(this, { url, method, headers, body }); }
        },
        createSession({ requestConfiguration: config }) {
          const session = {
            config,
            cancel() { this.canceled = true; },
            close() { this.closed = true; },
            async fetch(request) {
              this.request = request;
              return send(config.tracing?.httpEventsHandler, request);
            }
          };
          sessions.push(session);
          return session;
        }
      }
    }
  };
  const mod = { exports: {} };
  const win = {};
  new Function("module", "window", "require", bundled)(mod, win, name => kits[name]);
  const { fetch, invoke, Transport } = mod.exports;
  const transport = new Transport(
    (id, ok, json, error) => queueMicrotask(() => win.__ociraResolve(id, ok, ok ? JSON.parse(json) : error)),
    (name, json) => {
      events.push(name);
      queueMicrotask(() => win.__ociraEvent(name, JSON.parse(json)));
    }
  );
  win.ociraNative = {
    invoke(raw) {
      const { id, method, params } = JSON.parse(raw);
      transport.handle(id, method, params);
    }
  };
  t.after(() => transport.close());
  return { fetch, invoke, transport, sessions, events };
}

test("only the selected HTTPS gateway, exact mobile routes and validated client WSS URLs are allowed", async t => {
  const { fetch, invoke, transport, sessions } = harness(t, () => ({ statusCode: 204, headers: {} }));
  for (const url of [
    "http://relay.hwxzi.top", "https://relay.hwxzi.top?q=1", "https://user@relay.hwxzi.top",
    "https://host/a/../b", "https://host/%2f", "https://host/#frag", "https://host:99999"
  ]) assert.equal(transport.setGateway(url), false, url);
  const gateway = "https://lan.example:8443/relay";
  assert.equal(transport.setGateway(gateway), true);
  for (const url of [
    base + "/auth/me", "https://lan.example:8443/relay2/v1/auth/me", gateway + "/v1/anything",
    gateway + "/v1/history/conversations/../messages", gateway + "/v1/history/tasks/a/%2e%2e",
    gateway + "/v1/history/tasks/%252F/1", gateway + "/v1/auth/me#fragment",
    gateway + "/v1/history/tasks/a%5cb/1"
  ]) await assert.rejects(fetch(url));
  await assert.rejects(fetch(gateway + "/v1/auth/me", { headers: { Host: "elsewhere.example" } }));
  await assert.rejects(fetch(gateway + "/v1/auth/me", { method: "DELETE" }));
  assert.equal(sessions.length, 0);
  const socket = "wss://lan.example:8443/relay/v1/remote/ws?role=client&token=fixture_1&protocol=2";
  assert.equal(await invoke("ws.validate", { url: socket }), true);
  for (const url of [
    socket.replace("wss:", "ws:"), socket.replace("client", "host"), socket + "&token=other",
    socket.replace("lan.example", "lan.example.evil"), socket.replace("/relay/", "/"), socket.replace("=2", "=3")
  ]) await assert.rejects(invoke("ws.validate", { url }));
  const reply = await fetch(gateway + "/v1/auth/me", { method: "PATCH", body: "{}" });
  assert.equal(reply.status, 204);
  assert.equal(sessions[0].request.method, "PATCH");
  assert.equal(sessions[0].config.transfer.autoRedirect, false);
  assert.equal(sessions[0].config.security.remoteValidation, 'system');
  assert.ok(sessions[0].closed);
});

test("legacy pairing migration reads only the current account's pairing list", async t => {
  const { fetch, sessions } = harness(t, () => ({ statusCode: 204, headers: {} }));
  const target = base + "/remote/pairings";
  await assert.rejects(fetch(target, { method: "DELETE" }));
  await assert.rejects(fetch(target + "?user=other"));
  await assert.rejects(fetch(target + "/other"));
  const result = await fetch(target, { method: "GET" });
  assert.equal(result.status, 204);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].request.method, "GET");
});

test("REST responses round-trip multiple proxy chunks, omit sensitive headers and block redirects", async t => {
  const text = "Ocira 测试 ".repeat(10000);
  const { fetch, sessions, events } = harness(t, (_handler, request) => ({
    statusCode: request.url.endsWith("/me") ? 307 : 200,
    headers: { "Set-Cookie": "private", "Content-Type": "application/json" }, body: bytes(text)
  }));
  const result = await fetch(base + "/history/tasks/device/task/events?beforeSeq=3");
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(await result.text(), text);
  assert.ok(events.filter(name => name === "http.data").length >= 3);
  await assert.rejects(fetch(base + "/auth/me"));
  assert.ok(sessions.every(s => s.closed));
});

test("streaming delivers early, preserves split UTF-8 and waits for the reader before releasing the next chunk", async t => {
  const data = bytes("data: 你好\n\n");
  let firstDrained = false;
  const { fetch, events, sessions } = harness(t, async handler => {
    const headers = { "Content-Type": "text/event-stream; charset=utf-8", "X-Conversation-Id": "cid" };
    handler.onHeaderReceive(headers);
    await handler.onDataReceive(data.slice(0, 7));
    firstDrained = true;
    await handler.onDataReceive(data.slice(7));
    return { statusCode: 200, headers };
  });
  const response = await fetch(chat, options);
  await tick();
  assert.equal(response.headers.get("x-conversation-id"), "cid");
  assert.equal(firstDrained, false);
  assert.deepEqual(events, ["http.data"]);
  assert.equal(await response.text(), "data: 你好\n\n");
  assert.equal(sessions[0].request.headers.authorization, "Bearer test-session");
  assert.deepEqual(events, ["http.data", "http.data", "http.end"]);
});

test("chat JSON fallback retains actual 401 for session rotation without reflecting SDK diagnostics", async t => {
  const { fetch } = harness(t, async handler => {
    if (!handler) throw new Error("secret-session-token");
    const headers = { "content-type": "application/json" };
    handler.onHeaderReceive(headers);
    await handler.onDataReceive(bytes('{"error":'));
    await handler.onDataReceive(bytes('"expired"}'));
    return { statusCode: 401, headers };
  });
  const response = await fetch(chat, options);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "expired" });
  await assert.rejects(fetch(base + "/auth/me"), e => !e.message.includes("secret-session-token"));
});

test("abort and gateway replacement release pending reads; late callbacks cannot write more events", async t => {
  const { fetch, transport, sessions, events } = harness(t, async handler => {
    const headers = { "Content-Type": "text/event-stream" };
    handler.onHeaderReceive(headers);
    await handler.onDataReceive(bytes("first"));
    await handler.onDataReceive(bytes("late"));
    return { statusCode: 200, headers };
  });
  const abort = new AbortController();
  const response = await fetch(chat, { ...options, signal: abort.signal });
  abort.abort();
  await assert.rejects(response.text(), { name: "AbortError" });
  const second = await fetch(chat, options);
  assert.equal(transport.setGateway("https://another.example"), true);
  await assert.rejects(second.text());
  await tick();
  assert.ok(sessions.every(s => s.canceled && s.closed));
  assert.deepEqual(events, ["http.data", "http.end", "http.data", "http.end", "gateway.changed"]);
});
