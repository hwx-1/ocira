import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { utf8Encode } from "../../lib/bytes";
import { decodeCanonicalBase64, frameEnvelope, sealFrame, setRemoteRandomSource } from "../e2ee";
import type { RemotePairingRecord } from "../../lib/types";

const requireNative = createRequire(import.meta.url);
const expoPath = requireNative.resolve("expo-crypto");
const previous = requireNative.cache[expoPath];
requireNative.cache[expoPath] = {
  id: expoPath, filename: expoPath, loaded: true,
  exports: { getRandomBytes: (n: number) => Uint8Array.from(randomBytes(n)), randomUUID }
} as NodeModule;
const { RemoteEngineClient } = requireNative("../remote-client.ts") as typeof import("../remote-client");
if (previous) requireNative.cache[expoPath] = previous;
else delete requireNative.cache[expoPath];

const vectors = JSON.parse(readFileSync(new URL("../../../../../scripts/remote-e2ee-vectors.json", import.meta.url), "utf8"));
const bytes = (b64: string) => decodeCanonicalBase64(b64)!;

class MockSocket extends EventTarget {
  static latest: MockSocket;
  readyState = 0;
  sent: string[] = [];
  constructor() {
    super();
    MockSocket.latest = this;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(text: string) { this.sent.push(text); }
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: typeof data === "string" ? data : JSON.stringify(data) }));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

const pairing: RemotePairingRecord = {
  v: 2, pairingId: "pairing-test", hostId: "host-vector", hostPublicKeyB64: vectors.expected.hostPublicKeyB64,
  relay: "https://relay.example.test", clientToken: "fixture", hostName: "test", platform: "macos", pairedAt: 0
};

function deterministicFirstHandshake() {
  let call = 0;
  setRemoteRandomSource((n) => ++call === 1 ? bytes(vectors.inputs.clientSecretKeyB64)
    : call === 2 ? bytes(vectors.inputs.clientNonceB64) : Uint8Array.from(randomBytes(n)));
}

test("v2 waits while offline, authenticates, rejects pending requests and rekeys after the host returns", async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = MockSocket as unknown as typeof WebSocket;
  const client = new RemoteEngineClient();
  t.after(() => { client.disconnect(); globalThis.WebSocket = original; setRemoteRandomSource(null); });
  deterministicFirstHandshake();
  const states: string[] = [];
  client.onState((state) => states.push(state));
  const connection = client.connect(pairing);
  const socket = MockSocket.latest;
  socket.open();
  await connection;
  socket.receive({ sys: "peer", online: false });
  assert.deepEqual(socket.sent, []);
  assert.equal(client.connected, false);
  assert.equal(states.at(-1), "reconnecting");

  socket.receive({ sys: "peer", online: true });
  assert.deepEqual(JSON.parse(socket.sent[0]), vectors.inputs.hello);
  assert.equal(client.peerOnline, false);
  await assert.rejects(client.request("task.list"), /尚未连接/);
  socket.receive(vectors.inputs.ready);
  assert.equal(socket.sent.length, 2);
  assert.equal(client.connected, false);
  socket.receive(frameEnvelope(sealFrame({
    key: bytes(vectors.expected.desktopToMobileKeyB64),
    sessionId: bytes(vectors.expected.sessionIdB64),
    direction: "desktop-to-mobile", payloadKind: "text", counter: 0n,
    payload: utf8Encode(JSON.stringify({ type: "e2ee_authenticated", v: 2, transcriptHashB64: vectors.expected.transcriptHashB64 }))
  })));
  assert.equal(client.connected, true);
  assert.equal(client.peerOnline, true);

  const pending = client.request("approval.resolve");
  const rejected = assert.rejects(pending, /连接已中断/);
  socket.receive({ sys: "peer", online: false });
  await rejected;
  assert.equal(client.connected, false);
  assert.equal(client.peerOnline, false);
  assert.deepEqual(client.capabilities, []);
  socket.receive({ sys: "peer", online: true });
  assert.equal(JSON.parse(socket.sent.at(-1)!).type, "e2ee_hello");
  assert.notDeepEqual(JSON.parse(socket.sent.at(-1)!), vectors.inputs.hello);
  assert.equal(client.connected, false);
});
test("stale socket callbacks cannot alter the newest connection", async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = MockSocket as unknown as typeof WebSocket;
  const client = new RemoteEngineClient();
  t.after(() => { client.disconnect(); globalThis.WebSocket = original; setRemoteRandomSource(null); });
  deterministicFirstHandshake();
  const old = client.connect(pairing);
  const first = MockSocket.latest;
  const live = client.connect(pairing);
  const second = MockSocket.latest;
  second.open();
  await Promise.all([old, live]);
  first.receive({ sys: "error", message: "stale rejection" });
  second.receive({ sys: "peer", online: true });
  assert.equal(JSON.parse(second.sent[0]).type, "e2ee_hello");
});
test("a replacement host cannot reuse an in-flight handshake, and revocation is terminal", async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = MockSocket as unknown as typeof WebSocket;
  const client = new RemoteEngineClient();
  t.after(() => { client.disconnect(); globalThis.WebSocket = original; setRemoteRandomSource(null); });
  deterministicFirstHandshake();
  const states: string[] = [];
  client.onState((state) => states.push(state));
  const connection = client.connect(pairing);
  const first = MockSocket.latest;
  first.open();
  await connection;
  first.receive({ sys: "peer", online: true });
  assert.equal(first.sent.length, 1);
  first.receive({ sys: "peer", online: true });
  assert.equal(first.readyState, 3);
  assert.equal(first.sent.length, 1);
  assert.equal(states.at(-1), "reconnecting");

  const next = client.connect(pairing);
  const second = MockSocket.latest;
  second.open();
  await next;
  second.close(4001);
  assert.equal(client.connected, false);
  assert.equal(states.at(-1), "failed");
});

test("mobile RPC keeps the host code, disposition and business identity on rejected frames", async () => {
  const client = new RemoteEngineClient();
  await assert.rejects(client.request("task.start", { requestId: "r" }), {
    source: "transport", acceptance: "not_sent", requestId: "r"
  });
  const wire = client as unknown as {
    handlePlaintext(text: string): void;
    pending: Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: null }>;
  };
  for (const code of [-32602, -32001, -32601]) {
    const response = new Promise((resolve, reject) => wire.pending.set("frame", { resolve, reject, timer: null }));
    wire.handlePlaintext(JSON.stringify({ id: "frame", error: { code, message: "rejected", requestId: "r" } }));
    await assert.rejects(response, { code, source: "daemon", acceptance: "rejected", requestId: "r" });
    assert.equal(wire.pending.size, 0);
  }
});
