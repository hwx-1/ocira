#!/usr/bin/env node
/**
 * remote-e2ee-vectors.mjs — 远控端到端加密 v2 的跨实现固定向量。
 *
 * 用 protocol-sdk 的纯编码器（转录 / 帧头 / IV）+ node:crypto（SHA-256 / HKDF / AES-256-GCM）
 * 生成固定的四项能力样例，写入 scripts/remote-e2ee-vectors.json。当前 SDK 的能力列表另行测试。
 * 宿主（node:crypto）、Web 与移动端（noble）三端都跑同一份向量，保证字节级一致。
 *
 * 运行：node scripts/remote-e2ee-vectors.mjs
 */
import { createCipheriv, createHash, hkdfSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sdk = await import(pathToFileURL(path.join(ROOT, "packages/protocol-sdk/dist/index.js")).href);
const { x25519 } = await import(pathToFileURL(path.join(ROOT, "packages/mobile-shared/node_modules/@noble/curves/ed25519.js")).href);

const {
  REMOTE_E2EE_INFO_LABEL,
  REMOTE_E2EE_SALT_LABEL,
  encodeBase64,
  encodeRemoteE2eeHeader,
  encodeRemoteE2eeIv,
  encodeRemoteE2eeTranscript
} = sdk;

const bytes = (seed, length) => Uint8Array.from({ length }, (_, index) => (index * 37 + seed) % 256);
const label = (text) => Uint8Array.from(Buffer.from(text, "utf8"));
const concat = (parts) => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const sha256 = (input) => Uint8Array.from(createHash("sha256").update(input).digest());

// v2 握手会把版本及能力逐字写入转录。不要随 SDK 新增能力改写历史样例。
const originalCapabilities = [
  "remote.e2ee.v2",
  "remote.tasks.snapshot.v1",
  "remote.events.ack.v1",
  "remote.stream.resume.v1"
];

export function buildVectors(capabilities = originalCapabilities) {
  const clientSecretKey = bytes(11, 32);
  const clientPublicKey = x25519.getPublicKey(clientSecretKey);
  const hostSecretKey = bytes(23, 32);
  const hostPublicKey = x25519.getPublicKey(hostSecretKey);
  const clientNonce = bytes(31, 32);
  const desktopNonce = bytes(47, 32);

  const context = {
    protocol: "myagent-remote",
    initiator: "mobile",
    responder: "desktop",
    transport: "relay",
    relayHostId: "host-vector"
  };

  const hello = {
    type: "e2ee_hello",
    v: 2,
    clientPublicKeyB64: encodeBase64(clientPublicKey),
    clientNonceB64: encodeBase64(clientNonce),
    capabilities: { framing: [2], payloadKinds: ["text", "binary"] },
    clientProtocolVersion: 2,
    context
  };

  const ready = {
    type: "e2ee_ready",
    v: 2,
    desktopPublicKeyB64: encodeBase64(hostPublicKey),
    clientNonceB64: hello.clientNonceB64,
    desktopNonceB64: encodeBase64(desktopNonce),
    selection: { framing: 2, payloadKinds: ["text", "binary"] },
    hostProtocolVersion: 2,
    minClientProtocolVersion: 2,
    capabilities: [...capabilities],
    context
  };

  const transcript = encodeRemoteE2eeTranscript({
    hello,
    ready,
    clientPublicKey,
    clientNonce,
    desktopPublicKey: hostPublicKey,
    desktopNonce
  });
  const transcriptHash = sha256(transcript);

  const sharedSecret = x25519.getSharedSecret(clientSecretKey, hostPublicKey);
  const salt = sha256(concat([label(REMOTE_E2EE_SALT_LABEL), clientNonce, desktopNonce]));
  const info = concat([label(REMOTE_E2EE_INFO_LABEL), transcriptHash]);
  const expanded = new Uint8Array(hkdfSync("sha256", Buffer.from(sharedSecret), Buffer.from(salt), Buffer.from(info), 96));

  const mobileToDesktopKey = expanded.slice(0, 32);
  const desktopToMobileKey = expanded.slice(32, 64);
  const sessionId = expanded.slice(64, 96);

  const payload = label('{"jsonrpc":"2.0","id":"vec-1","method":"system.ping","params":{}}');
  const header = encodeRemoteE2eeHeader(sessionId, "mobile-to-desktop", "text", 0n);
  const iv = encodeRemoteE2eeIv(sessionId, "mobile-to-desktop", "text", 0n);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(mobileToDesktopKey), Buffer.from(iv));
  cipher.setAAD(Buffer.from(header));
  const frame = concat([iv, Uint8Array.from(Buffer.concat([cipher.update(Buffer.from(payload)), cipher.final()])), Uint8Array.from(cipher.getAuthTag())]);

  return {
    inputs: {
      clientSecretKeyB64: encodeBase64(clientSecretKey),
      hostSecretKeyB64: encodeBase64(hostSecretKey),
      clientNonceB64: encodeBase64(clientNonce),
      desktopNonceB64: encodeBase64(desktopNonce),
      hello,
      ready,
      payloadB64: encodeBase64(payload)
    },
    expected: {
      clientPublicKeyB64: encodeBase64(clientPublicKey),
      hostPublicKeyB64: encodeBase64(hostPublicKey),
      sharedSecretB64: encodeBase64(sharedSecret),
      transcriptB64: encodeBase64(transcript),
      transcriptHashB64: encodeBase64(transcriptHash),
      mobileToDesktopKeyB64: encodeBase64(mobileToDesktopKey),
      desktopToMobileKeyB64: encodeBase64(desktopToMobileKey),
      sessionIdB64: encodeBase64(sessionId),
      headerB64: encodeBase64(header),
      ivB64: encodeBase64(iv),
      frameB64: encodeBase64(frame)
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const vectors = buildVectors();
  const target = path.join(ROOT, "scripts/remote-e2ee-vectors.json");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(vectors, null, 2)}\n`, "utf8");
  console.log(`[vectors] 已写入 ${path.relative(ROOT, target)}`);
  console.log(`[vectors] sessionId=${vectors.expected.sessionIdB64} transcriptHash=${vectors.expected.transcriptHashB64}`);
}
