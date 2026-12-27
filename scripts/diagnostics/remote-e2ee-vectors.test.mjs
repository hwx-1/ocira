// Run after building the protocol SDK and installing the mobile dependencies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  REMOTE_CAPABILITIES,
  REMOTE_MIN_CLIENT_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION
} from "../../packages/protocol-sdk/dist/index.js";
import { buildVectors } from "../remote-e2ee-vectors.mjs";

const daemonRequire = createRequire(new URL("../../packages/agent-daemon/package.json", import.meta.url));
await import(pathToFileURL(daemonRequire.resolve("tsx")).href);
const host = await import("../../packages/agent-daemon/src/system/remote-e2ee.ts");
const require = createRequire(import.meta.url);
const web = require("../../apps/web/src/lib/remote-e2ee.ts");
const mobile = require("../../packages/mobile-shared/src/remote/e2ee.ts");

const fixture = readFileSync(new URL("../remote-e2ee-vectors.json", import.meta.url), "utf8");
const original = JSON.parse(fixture);
const current = buildVectors(REMOTE_CAPABILITIES);
const bytes = value => Uint8Array.from(Buffer.from(value, "base64"));

test("固定 v2 向量可逐字节重建，新增能力不改写历史样例", () => {
  assert.equal(JSON.stringify(buildVectors(), null, 2) + "\n", fixture.replaceAll("\r\n", "\n"));
});

test("当前握手覆盖 SDK 公布的全部能力并绑定到转录", () => {
  assert.equal(current.inputs.hello.clientProtocolVersion, REMOTE_PROTOCOL_VERSION);
  assert.equal(current.inputs.ready.hostProtocolVersion, REMOTE_PROTOCOL_VERSION);
  assert.equal(current.inputs.ready.minClientProtocolVersion, REMOTE_MIN_CLIENT_PROTOCOL_VERSION);
  assert.deepEqual(current.inputs.ready.capabilities, REMOTE_CAPABILITIES);
  assert.ok(current.inputs.ready.capabilities.includes("remote.task-review.v1"));
  assert.notEqual(current.expected.transcriptHashB64, original.expected.transcriptHashB64);
});

for (const [name, { inputs, expected }] of [["原始 v2", original], ["当前能力", current]]) {
  test(`${name} · 宿主派生两个方向的密钥并打开首帧`, () => {
    const keys = host.deriveSessionKeys({
      sharedSecret: bytes(expected.sharedSecretB64),
      transcript: bytes(expected.transcriptB64),
      clientNonce: bytes(inputs.clientNonceB64),
      desktopNonce: bytes(inputs.desktopNonceB64)
    });
    assert.deepEqual(keys.sessionId, bytes(expected.sessionIdB64));
    assert.deepEqual(keys.mobileToDesktopKey, bytes(expected.mobileToDesktopKeyB64));
    assert.deepEqual(keys.desktopToMobileKey, bytes(expected.desktopToMobileKeyB64));
    const payload = host.openFrame({
      key: keys.mobileToDesktopKey,
      sessionId: keys.sessionId,
      direction: "mobile-to-desktop",
      payloadKind: "text",
      expectedCounter: 0n,
      frame: bytes(expected.frameB64)
    });
    assert.deepEqual(payload, bytes(inputs.payloadB64));
  });

  for (const [client, implementation] of [["Web", web], ["移动端", mobile]]) {
    test(`${name} · ${client}握手和首帧与宿主一致`, async () => {
      const session = implementation.ClientSession.create({
        pinnedHostPublicKeyB64: expected.hostPublicKeyB64,
        transport: "relay",
        relayHostId: "host-vector",
        clientSecretKey: bytes(inputs.clientSecretKeyB64),
        clientNonce: bytes(inputs.clientNonceB64)
      });
      assert.deepEqual(session.hello, inputs.hello);
      assert.equal(session.acceptReady(inputs.ready).ok, true);
      assert.equal(session.transcriptHash, expected.transcriptHashB64);
      assert.deepEqual(await session.seal(bytes(inputs.payloadB64)), bytes(expected.frameB64));
    });
  }
}
