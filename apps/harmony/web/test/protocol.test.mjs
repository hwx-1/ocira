import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: {
    contents: 'export { RelaySocket } from "./src/transport.ts"; export { invoke } from "./src/bridge.ts";',
    resolveDir: fileURLToPath(new URL("..", import.meta.url))
  },
  bundle: true, format: "cjs", write: false
}).outputFiles[0].text;

function harness() {
  const requests = [];
  const sockets = [];
  const window = { ociraNative: { invoke: raw => requests.push(JSON.parse(raw)) } };
  const module = { exports: {} };
  class Socket {
    bufferedAmount = 0;
    constructor(url) { this.url = url; sockets.push(this); }
    send(value) { this.sent = value; }
    close(code, reason) { this.onclose({ code, reason }); }
  }
  new Function("module", "window", "globalThis", code)(module, window, { WebSocket: Socket, fetch });
  return { window, requests, sockets, ...module.exports };
}

const url = "wss://example.com/v1/remote/ws?role=client&token=test&protocol=2";
test("native validation precedes WSS; first peer frame arrives, gateway changes force close", async () => {
  const { window, requests, sockets, RelaySocket } = harness();
  assert.throws(() => new RelaySocket("ws://example.com"));
  const ws = new RelaySocket(url);
  const events = [];
  ws.addEventListener("open", () => events.push("opened"));
  ws.addEventListener("message", e => events.push(e.data));
  ws.addEventListener("close", e => events.push(e.code));
  assert.equal(requests[0].method, "ws.validate");
  assert.equal(sockets.length, 0);
  window.__ociraResolve(requests[0].id, true, true);
  await tick();
  const peer = sockets[0];
  assert.equal(peer.url, url);
  peer.onopen();
  peer.onmessage({ data: "peer" });
  ws.send("message");
  assert.equal(peer.sent, "message");
  peer.bufferedAmount = 32 * 1024 * 1024;
  assert.throws(() => ws.send("one more"));
  window.__ociraEvent("gateway.changed", {});
  assert.equal(ws.readyState, 3);
  assert.deepEqual(events, ["opened", "peer", 1000]);
  assert.throws(() => ws.send("closed"));
});

test("validation failures and changes during validation cannot open a socket", async () => {
  for (const changed of [false, true]) {
    const { window, requests, sockets, RelaySocket } = harness();
    const ws = new RelaySocket(url);
    if (changed) window.__ociraEvent("gateway.changed", {});
    window.__ociraResolve(requests[0].id, changed, changed);
    await tick();
    assert.equal(ws.readyState, 3);
    assert.equal(sockets.length, 0);
  }
});

test("cancellation ignores a late native callback and never settles another pending request", async () => {
  const { window, requests, invoke } = harness();
  const controller = new AbortController();
  const one = invoke("secure.get", { key: "a" }, 1000, controller.signal);
  const two = invoke("secure.get", { key: "b" });
  controller.abort();
  await assert.rejects(one, { name: "AbortError" });
  window.__ociraResolve(requests[0].id, true, "wrong");
  window.__ociraResolve(requests[1].id, true, "right");
  assert.equal(await two, "right");
});
