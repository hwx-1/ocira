import { describe, expect, it } from "vitest";
import {
  REMOTE_E2EE_HEADER_LENGTH,
  REMOTE_E2EE_IV_LENGTH,
  REMOTE_E2EE_SESSION_ID_LENGTH,
  RemoteE2eeHelloSchema,
  RemoteE2eeReadySchema,
  decodeCanonicalBase64,
  encodeBase64,
  encodeRemoteE2eeHeader,
  encodeRemoteE2eeIv,
  encodeRemoteE2eeTranscript,
  validateRemoteE2eeHandshake,
  type RemoteE2eeHandshake,
  type RemoteE2eeHello,
  type RemoteE2eeReady
} from "../remote-e2ee.js";

const bytes = (seed: number, length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => (index * 31 + seed) % 256);

const clientPublicKey = bytes(1, 32);
const clientNonce = bytes(2, 32);
const desktopPublicKey = bytes(3, 32);
const desktopNonce = bytes(4, 32);

const hello: RemoteE2eeHello = {
  type: "e2ee_hello",
  v: 2,
  clientPublicKeyB64: encodeBase64(clientPublicKey),
  clientNonceB64: encodeBase64(clientNonce),
  capabilities: { framing: [2], payloadKinds: ["text", "binary"] },
  clientProtocolVersion: 2,
  context: {
    protocol: "myagent-remote",
    initiator: "mobile",
    responder: "desktop",
    transport: "relay",
    relayHostId: "host-1"
  }
};

const ready: RemoteE2eeReady = {
  type: "e2ee_ready",
  v: 2,
  desktopPublicKeyB64: encodeBase64(desktopPublicKey),
  clientNonceB64: hello.clientNonceB64,
  desktopNonceB64: encodeBase64(desktopNonce),
  selection: { framing: 2, payloadKinds: ["text", "binary"] },
  hostProtocolVersion: 2,
  minClientProtocolVersion: 1,
  capabilities: ["remote.e2ee.v2"],
  context: hello.context
};

const baseHandshake: RemoteE2eeHandshake = {
  hello,
  ready,
  clientPublicKey,
  clientNonce,
  desktopPublicKey,
  desktopNonce
};

describe("规范 base64", () => {
  it("往返一致且接受规范编码", () => {
    for (const length of [0, 1, 2, 3, 31, 32, 33, 64]) {
      const raw = bytes(length, length);
      const encoded = encodeBase64(raw);
      expect(decodeCanonicalBase64(encoded, length)).toEqual(raw);
    }
  });

  it("拒绝非规范编码、错误长度与非法字符", () => {
    expect(decodeCanonicalBase64("AAA")).toBeNull(); // 缺填充
    expect(decodeCanonicalBase64("A===")).toBeNull(); // 填充前不足 2 字符
    expect(decodeCanonicalBase64("AB!D")).toBeNull(); // 非法字符
    expect(decodeCanonicalBase64("AAAA", 4)).toBeNull(); // 声明长度不符（"AAAA" 只有 3 字节）
    expect(decodeCanonicalBase64("AB==", 1)).toBeNull(); // 末位比特非零：非规范别名
  });
});

describe("握手 schema", () => {
  it("接受合法 hello / ready", () => {
    expect(RemoteE2eeHelloSchema.safeParse(hello).success).toBe(true);
    expect(RemoteE2eeReadySchema.safeParse(ready).success).toBe(true);
  });

  it("多一个字段即拒（exact key set）", () => {
    expect(RemoteE2eeHelloSchema.safeParse({ ...hello, extra: 1 }).success).toBe(false);
    expect(RemoteE2eeReadySchema.safeParse({ ...ready, extra: 1 }).success).toBe(false);
  });

  it("上下文与能力字段必须严格", () => {
    expect(
      RemoteE2eeHelloSchema.safeParse({ ...hello, context: { ...hello.context, protocol: "other" } }).success
    ).toBe(false);
    expect(
      RemoteE2eeHelloSchema.safeParse({ ...hello, capabilities: { framing: [1], payloadKinds: ["text"] } }).success
    ).toBe(false);
  });
});

describe("握手校验", () => {
  it("合法握手返回解码后的密钥与 nonce", () => {
    const handshake = validateRemoteE2eeHandshake(hello, ready);
    expect(handshake).not.toBeNull();
    expect(handshake?.clientPublicKey).toEqual(clientPublicKey);
    expect(handshake?.desktopNonce).toEqual(desktopNonce);
  });

  it("nonce 未回显 / 上下文不一致 / 多字段 / 非规范 base64 一律拒绝", () => {
    expect(validateRemoteE2eeHandshake(hello, { ...ready, clientNonceB64: encodeBase64(bytes(7, 32)) })).toBeNull();
    expect(
      validateRemoteE2eeHandshake(hello, { ...ready, context: { ...ready.context, transport: "direct" } })
    ).toBeNull();
    expect(validateRemoteE2eeHandshake({ ...hello, extra: true }, ready)).toBeNull();
    expect(
      validateRemoteE2eeHandshake({ ...hello, clientPublicKeyB64: "AB==" }, ready)
    ).toBeNull();
    expect(
      validateRemoteE2eeHandshake({ ...hello, clientNonceB64: encodeBase64(bytes(2, 16)) }, {
        ...ready,
        clientNonceB64: encodeBase64(bytes(2, 16))
      })
    ).toBeNull(); // nonce 长度非法
  });
});

describe("转录编码", () => {
  it("确定性：同样输入得到同样字节", () => {
    expect(encodeRemoteE2eeTranscript(baseHandshake)).toEqual(encodeRemoteE2eeTranscript(baseHandshake));
  });

  it("任一字段变化都会改变转录（防篡改 / 防降级）", () => {
    const base = encodeRemoteE2eeTranscript(baseHandshake);

    const otherNonce = bytes(9, 32);
    expect(
      encodeRemoteE2eeTranscript({
        ...baseHandshake,
        ready: { ...ready, desktopNonceB64: encodeBase64(otherNonce) },
        desktopNonce: otherNonce
      })
    ).not.toEqual(base);

    expect(
      encodeRemoteE2eeTranscript({
        ...baseHandshake,
        hello: { ...hello, capabilities: { framing: [2], payloadKinds: ["text"] } }
      })
    ).not.toEqual(base);

    const directContext = { ...hello.context, transport: "direct" as const };
    expect(
      encodeRemoteE2eeTranscript({
        ...baseHandshake,
        hello: { ...hello, context: directContext },
        ready: { ...ready, context: directContext }
      })
    ).not.toEqual(base);

    expect(
      encodeRemoteE2eeTranscript({
        ...baseHandshake,
        ready: { ...ready, capabilities: ["remote.e2ee.v2", "remote.tasks.snapshot.v1"] }
      })
    ).not.toEqual(base);
  });
});

describe("帧头与 IV 布局", () => {
  const sessionId = bytes(5, REMOTE_E2EE_SESSION_ID_LENGTH);

  it("头 42 字节：sessionId ‖ direction ‖ payloadKind ‖ counter(uint64BE)", () => {
    const header = encodeRemoteE2eeHeader(sessionId, "mobile-to-desktop", "text", 1n);
    expect(header.length).toBe(REMOTE_E2EE_HEADER_LENGTH);
    expect(Array.from(header.subarray(0, 32))).toEqual(Array.from(sessionId));
    expect(header[32]).toBe(0); // mobile-to-desktop
    expect(header[33]).toBe(0); // text
    expect(Array.from(header.subarray(34))).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);

    const reverse = encodeRemoteE2eeHeader(sessionId, "desktop-to-mobile", "binary", 258n);
    expect(reverse[32]).toBe(1);
    expect(reverse[33]).toBe(1);
    expect(Array.from(reverse.subarray(34))).toEqual([0, 0, 0, 0, 0, 0, 1, 2]);
  });

  it("IV 12 字节且随方向 / 类型 / counter 变化", () => {
    const iv = encodeRemoteE2eeIv(sessionId, "mobile-to-desktop", "text", 7n);
    expect(iv.length).toBe(REMOTE_E2EE_IV_LENGTH);
    expect(iv[0]).toBe(sessionId[0]);
    expect(iv[1]).toBe(sessionId[1]);
    expect(iv[2]).toBe(2); // 帧版本
    expect(iv[3]).toBe(0b00); // direction 0 << 1 | kind 0
    expect(Array.from(iv.subarray(4))).toEqual([0, 0, 0, 0, 0, 0, 0, 7]);

    expect(encodeRemoteE2eeIv(sessionId, "desktop-to-mobile", "text", 7n)[3]).toBe(0b10);
    expect(encodeRemoteE2eeIv(sessionId, "mobile-to-desktop", "binary", 7n)[3]).toBe(0b01);
    expect(encodeRemoteE2eeIv(sessionId, "mobile-to-desktop", "text", 8n)).not.toEqual(iv);
  });

  it("sessionId 长度非法时抛错", () => {
    expect(() => encodeRemoteE2eeHeader(bytes(1, 16), "mobile-to-desktop", "text", 0n)).toThrow();
  });
});
