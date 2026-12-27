import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ClientSession,
  decodeCanonicalBase64,
  deriveSessionKeys,
  encodeBase64,
  encodeHeader,
  encodeIv,
  encodeTranscript,
  openFrame,
  sealFrame,
  setRemoteRandomSource
} from "../e2ee";

/**
 * 移动端 e2ee 实现 vs 跨实现固定向量（scripts/remote-e2ee-vectors.json）。
 * 宿主用 node:crypto、移动端与 Web 用 noble，三端必须逐字节一致。
 */

const vectors = JSON.parse(
  readFileSync(new URL("../../../../../scripts/remote-e2ee-vectors.json", import.meta.url), "utf8")
) as {
  inputs: {
    clientSecretKeyB64: string;
    hostSecretKeyB64: string;
    clientNonceB64: string;
    desktopNonceB64: string;
    hello: Record<string, unknown>;
    ready: Record<string, unknown>;
    payloadB64: string;
  };
  expected: Record<string, string>;
};

const bytes = (value: string): Uint8Array => {
  const decoded = decodeCanonicalBase64(value);
  assert.ok(decoded, `向量字段不是规范 base64: ${value.slice(0, 16)}`);
  return decoded;
};

const clientSecretKey = bytes(vectors.inputs.clientSecretKeyB64);
const clientNonce = bytes(vectors.inputs.clientNonceB64);
const desktopNonce = bytes(vectors.inputs.desktopNonceB64);
const clientPublicKey = bytes(vectors.expected.clientPublicKeyB64);
const hostPublicKey = bytes(vectors.expected.hostPublicKeyB64);
const sharedSecret = bytes(vectors.expected.sharedSecretB64);
const sessionId = bytes(vectors.expected.sessionIdB64);
const mobileToDesktopKey = bytes(vectors.expected.mobileToDesktopKeyB64);

test("规范 base64：往返一致、拒绝非规范编码", () => {
  for (const length of [0, 1, 2, 3, 32, 33]) {
    const raw = Uint8Array.from({ length }, (_, index) => (index * 13 + length) % 256);
    assert.deepEqual(decodeCanonicalBase64(encodeBase64(raw), length), raw);
  }
  assert.equal(decodeCanonicalBase64("AAA"), null);
  assert.equal(decodeCanonicalBase64("AB!D"), null);
  assert.equal(decodeCanonicalBase64("AAAA", 4), null);
  assert.equal(decodeCanonicalBase64("AB==", 1), null);
});

test("转录编码与向量一致", () => {
  const transcript = encodeTranscript({
    hello: vectors.inputs.hello as never,
    ready: vectors.inputs.ready as never,
    clientPublicKey,
    clientNonce,
    desktopPublicKey: hostPublicKey,
    desktopNonce
  });
  assert.equal(encodeBase64(transcript), vectors.expected.transcriptB64);
});

test("帧头与 IV 布局与向量一致", () => {
  assert.equal(encodeBase64(encodeHeader(sessionId, "mobile-to-desktop", "text", 0n)), vectors.expected.headerB64);
  assert.equal(encodeBase64(encodeIv(sessionId, "mobile-to-desktop", "text", 0n)), vectors.expected.ivB64);
});

test("密钥调度与向量一致", () => {
  const keys = deriveSessionKeys({
    sharedSecret,
    transcript: bytes(vectors.expected.transcriptB64),
    clientNonce,
    desktopNonce
  });
  assert.equal(encodeBase64(keys.mobileToDesktopKey), vectors.expected.mobileToDesktopKeyB64);
  assert.equal(encodeBase64(keys.desktopToMobileKey), vectors.expected.desktopToMobileKeyB64);
  assert.equal(encodeBase64(keys.sessionId), vectors.expected.sessionIdB64);
  assert.equal(encodeBase64(keys.transcriptHash), vectors.expected.transcriptHashB64);
});

test("帧封装与向量一致，且 counter 不匹配一律拒绝（防重放 / 乱序）", () => {
  const payload = bytes(vectors.inputs.payloadB64);
  const frame = sealFrame({
    key: mobileToDesktopKey,
    sessionId,
    direction: "mobile-to-desktop",
    payloadKind: "text",
    counter: 0n,
    payload
  });
  assert.equal(encodeBase64(frame), vectors.expected.frameB64);

  const opened = openFrame({
    key: mobileToDesktopKey,
    sessionId,
    direction: "mobile-to-desktop",
    payloadKind: "text",
    expectedCounter: 0n,
    frame
  });
  assert.deepEqual(opened, payload);

  // 同一帧换 counter / 换方向 / 换类型都必须失败
  for (const override of [
    { expectedCounter: 1n },
    { direction: "desktop-to-mobile" as const },
    { payloadKind: "binary" as const }
  ]) {
    assert.equal(
      openFrame({
        key: mobileToDesktopKey,
        sessionId,
        direction: "mobile-to-desktop",
        payloadKind: "text",
        expectedCounter: 0n,
        frame,
        ...override
      }),
      null
    );
  }

  // 篡改密文必须失败
  const tampered = Uint8Array.from(frame);
  tampered[tampered.length - 1] ^= 0xff;
  assert.equal(
    openFrame({
      key: mobileToDesktopKey,
      sessionId,
      direction: "mobile-to-desktop",
      payloadKind: "text",
      expectedCounter: 0n,
      frame: tampered
    }),
    null
  );
});

test("握手：hello 与向量一致，ready 校验通过并绑定转录", () => {
  const session = ClientSession.create({
    pinnedHostPublicKeyB64: vectors.expected.hostPublicKeyB64,
    transport: "relay",
    relayHostId: "host-vector",
    clientSecretKey,
    clientNonce
  });
  assert.deepEqual(session.hello, vectors.inputs.hello);

  const result = session.acceptReady(vectors.inputs.ready);
  assert.deepEqual(result, { ok: true, capabilities: (vectors.inputs.ready as { capabilities: string[] }).capabilities });
  assert.equal(session.transcriptHash, vectors.expected.transcriptHashB64);
});

test("握手：pin 不符 / nonce 未回显 / 多字段 / 版本过低一律拒绝", () => {
  const create = (pinned: string) =>
    ClientSession.create({
      pinnedHostPublicKeyB64: pinned,
      transport: "relay",
      relayHostId: "host-vector",
      clientSecretKey,
      clientNonce
    });

  // pin 不符：宿主公钥被替换
  const otherHostKey = encodeBase64(Uint8Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256));
  assert.deepEqual(create(otherHostKey).acceptReady(vectors.inputs.ready), { ok: false, reason: "pin-mismatch" });

  const session = create(vectors.expected.hostPublicKeyB64);
  // nonce 未回显
  assert.deepEqual(
    session.acceptReady({ ...vectors.inputs.ready, clientNonceB64: vectors.inputs.desktopNonceB64 }),
    { ok: false, reason: "bad-transcript" }
  );
  // 多一个字段（exact key set）
  assert.deepEqual(session.acceptReady({ ...vectors.inputs.ready, extra: 1 }), { ok: false, reason: "malformed" });
  // 上下文不一致（relayHostId 被替换）
  assert.deepEqual(
    session.acceptReady({
      ...vectors.inputs.ready,
      context: { ...(vectors.inputs.ready as { context: Record<string, unknown> }).context, relayHostId: "host-other" }
    }),
    { ok: false, reason: "bad-transcript" }
  );
  // 上下文字段集不合法（direct 传输不允许带 relayHostId）
  assert.deepEqual(
    session.acceptReady({
      ...vectors.inputs.ready,
      context: { ...(vectors.inputs.ready as { context: Record<string, unknown> }).context, transport: "direct" }
    }),
    { ok: false, reason: "malformed" }
  );
  // 宿主要求更高的客户端协议版本
  assert.deepEqual(session.acceptReady({ ...vectors.inputs.ready, minClientProtocolVersion: 99 }), {
    ok: false,
    reason: "client-too-old"
  });
  // 宿主协议版本低于客户端
  assert.deepEqual(session.acceptReady({ ...vectors.inputs.ready, hostProtocolVersion: 1 }), {
    ok: false,
    reason: "server-too-old"
  });
});

test("injected native RNG supplies both the X25519 secret and nonce", () => {
  const calls: number[] = [];
  setRemoteRandomSource((n) => {
    calls.push(n);
    return Uint8Array.from(calls.length === 1 ? clientSecretKey : clientNonce);
  });
  try {
    const session = ClientSession.create({
      pinnedHostPublicKeyB64: vectors.expected.hostPublicKeyB64, transport: "relay", relayHostId: "host-vector"
    });
    assert.deepEqual(calls, [32, 32]);
    assert.deepEqual(session.hello, vectors.inputs.hello);
  } finally {
    setRemoteRandomSource(null);
  }
});
