import { z } from "zod";

/**
 * 远控端到端加密 v2 契约（握手 / 帧 / 能力位 / 版本）。
 * 只放常量、zod schema 与纯字节编码，不含任何密码学实现——三端（宿主 node:crypto、
 * Web 与移动端 noble）各自实现，但字节布局必须与本文件逐字节一致，
 * 由 scripts/remote-e2ee-vectors.mjs 的固定向量兜底校验。
 *
 * 设计要点（对齐 Orca 移动端 e2ee v2）：
 * - 配对时 pin 宿主长期 X25519 公钥；每次连接用客户端临时密钥 + 双方 nonce 做握手；
 * - 握手全部字段进入规范化转录（长度前缀 + 域分隔符），任何篡改/降级都会改变转录哈希；
 * - HKDF-SHA256 派生双向密钥与 sessionId，帧头绑定方向 / 类型 / 严格递增 counter（无重放、无乱序）。
 */

/** 当前远控协议版本（握手帧版本） */
export const REMOTE_PROTOCOL_VERSION = 2;
/** 走 v2 握手的客户端必须声明的最低协议版本（v1 静态密钥客户端不走握手） */
export const REMOTE_MIN_CLIENT_PROTOCOL_VERSION = 2;

/** 能力位：客户端与宿主按交集启用特性，缺能力位时回落到旧行为 */
export const REMOTE_CAPABILITIES = [
  "remote.e2ee.v2",
  "remote.tasks.snapshot.v1",
  "remote.events.ack.v1",
  "remote.stream.resume.v1",
  "terminal.mirror.v1",
  "notifications.remote-push.v1",
  "remote.task-control.v1",
  "remote.task-sandbox.v1",
  "remote.computer.v1",
  "remote.computer.live.v1",
  "remote.attachments.v1",
  "remote.task-review.v1",
  "remote.offline-queue.v1",
  "remote.cloud-fallback.v1",
  "queue.distributed-lease.v1"
] as const;
export type RemoteCapability = (typeof REMOTE_CAPABILITIES)[number];

export const REMOTE_E2EE_PROTOCOL_ID = "myagent-remote";
export const REMOTE_E2EE_TRANSCRIPT_DOMAIN = "myagent-remote-e2ee/v2/transcript";
export const REMOTE_E2EE_SALT_LABEL = "myagent-remote-e2ee/v2/salt\0";
export const REMOTE_E2EE_INFO_LABEL = "myagent-remote-e2ee/v2/session\0";
/** 离线封包（非交互式 X25519 临时-静态 ECDH）域分隔常量 */
export const REMOTE_E2EE_OFFLINE_SALT_LABEL = "myagent-remote-e2ee/offline-v1/salt\0";
export const REMOTE_E2EE_OFFLINE_INFO_LABEL = "myagent-remote-e2ee/offline-v1/box\0";

/** 帧 v2 布局常量 */
export const REMOTE_E2EE_FRAME_VERSION = 2;
export const REMOTE_E2EE_SESSION_ID_LENGTH = 32;
export const REMOTE_E2EE_HEADER_LENGTH = REMOTE_E2EE_SESSION_ID_LENGTH + 1 + 1 + 8;
export const REMOTE_E2EE_IV_LENGTH = 12;
export const REMOTE_E2EE_TAG_LENGTH = 16;
/** HKDF 输出长度：mobileToDesktopKey(32) + desktopToMobileKey(32) + sessionId(32) */
export const REMOTE_E2EE_KEY_SCHEDULE_LENGTH = 96;
/** 公钥 / nonce 长度（X25519 公钥 32 字节，握手 nonce 32 字节） */
export const REMOTE_E2EE_KEY_LENGTH = 32;
export const REMOTE_E2EE_NONCE_LENGTH = 32;

export const RemoteE2eeDirectionSchema = z.enum(["mobile-to-desktop", "desktop-to-mobile"]);
export type RemoteE2eeDirection = z.infer<typeof RemoteE2eeDirectionSchema>;

export const RemoteE2eePayloadKindSchema = z.enum(["text", "binary"]);
export type RemoteE2eePayloadKind = z.infer<typeof RemoteE2eePayloadKindSchema>;

export const RemoteE2eeContextSchema = z
  .object({
    protocol: z.literal(REMOTE_E2EE_PROTOCOL_ID),
    initiator: z.literal("mobile"),
    responder: z.literal("desktop"),
    transport: z.enum(["relay", "direct"]),
    relayHostId: z.string().max(128).optional()
  })
  .strict();
export type RemoteE2eeContext = z.infer<typeof RemoteE2eeContextSchema>;

export const RemoteE2eeCapabilitiesSchema = z
  .object({
    framing: z.array(z.literal(REMOTE_E2EE_FRAME_VERSION)).min(1).max(1),
    payloadKinds: z.array(RemoteE2eePayloadKindSchema).min(1).max(2)
  })
  .strict();

/** 客户端 → 宿主：握手请求（明文 JSON，不含任何秘密） */
export const RemoteE2eeHelloSchema = z
  .object({
    type: z.literal("e2ee_hello"),
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    clientPublicKeyB64: z.string().max(4096),
    clientNonceB64: z.string().max(4096),
    capabilities: RemoteE2eeCapabilitiesSchema,
    clientProtocolVersion: z.number().int().min(1).max(64),
    clientAppVersion: z.string().max(64).optional(),
    context: RemoteE2eeContextSchema
  })
  .strict();
export type RemoteE2eeHello = z.infer<typeof RemoteE2eeHelloSchema>;

/** 宿主 → 客户端：握手应答（必须回显 clientNonce，并给出能力选择与版本信息） */
export const RemoteE2eeReadySchema = z
  .object({
    type: z.literal("e2ee_ready"),
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    desktopPublicKeyB64: z.string().max(4096),
    clientNonceB64: z.string().max(4096),
    desktopNonceB64: z.string().max(4096),
    selection: z
      .object({
        framing: z.literal(REMOTE_E2EE_FRAME_VERSION),
        payloadKinds: z.array(RemoteE2eePayloadKindSchema).min(1).max(2)
      })
      .strict(),
    hostProtocolVersion: z.number().int().min(1).max(64),
    minClientProtocolVersion: z.number().int().min(1).max(64),
    capabilities: z.array(z.string().max(64)).max(32),
    context: RemoteE2eeContextSchema
  })
  .strict();
export type RemoteE2eeReady = z.infer<typeof RemoteE2eeReadySchema>;

/** 密文通道内的会话绑定鉴权（绑定本会话转录哈希与配对 id） */
export const RemoteE2eeAuthSchema = z
  .object({
    type: z.literal("e2ee_auth"),
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    transcriptHashB64: z.string().max(128),
    pairingId: z.string().max(128)
  })
  .strict();
export type RemoteE2eeAuth = z.infer<typeof RemoteE2eeAuthSchema>;

export const RemoteE2eeAuthenticatedSchema = z
  .object({
    type: z.literal("e2ee_authenticated"),
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    transcriptHashB64: z.string().max(128)
  })
  .strict();
export type RemoteE2eeAuthenticated = z.infer<typeof RemoteE2eeAuthenticatedSchema>;

export const RemoteE2eeRejectReasonSchema = z.enum([
  "malformed",
  "bad-transcript",
  "pin-mismatch",
  "unsupported-capability",
  "client-too-old",
  "server-too-old",
  "legacy-disabled"
]);
export type RemoteE2eeRejectReason = z.infer<typeof RemoteE2eeRejectReasonSchema>;

export const RemoteE2eeRejectSchema = z
  .object({
    type: z.literal("e2ee_reject"),
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    reason: RemoteE2eeRejectReasonSchema,
    /** 对应 REMOTE_ERRORS 的错误码（便于客户端按码分支，不参与转录） */
    code: z.number().int().optional()
  })
  .strict();
export type RemoteE2eeReject = z.infer<typeof RemoteE2eeRejectSchema>;

/** 握手拒绝原因 → REMOTE_ERRORS 错误码 */
export function remoteE2eeRejectCode(reason: RemoteE2eeRejectReason): number {
  switch (reason) {
    case "client-too-old":
      return -34010;
    case "server-too-old":
      return -34011;
    case "unsupported-capability":
      return -34015;
    default:
      return -34008;
  }
}

/** 文本帧承载的 v2 数据帧信封：{ v: 2, f: base64(帧字节) } */
export const RemoteE2eeFrameEnvelopeSchema = z
  .object({
    v: z.literal(REMOTE_E2EE_FRAME_VERSION),
    f: z.string().max(8 * 1024 * 1024)
  })
  .strict();
export type RemoteE2eeFrameEnvelope = z.infer<typeof RemoteE2eeFrameEnvelopeSchema>;

// ---------- 规范化 base64（握手字段必须用标准 base64 + 重新编码比对，拒绝非规范别名） ----------

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i++) BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += hasB2 ? BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

/** 严格解码：只接受规范编码（标准字母表 + 正确填充），长度不符或重新编码后不一致都返回 null */
export function decodeCanonicalBase64(value: string, expectedLength?: number): Uint8Array | null {
  if (typeof value !== "string" || value.length % 4 !== 0) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 61) break; // '=' 之后只能是填充
    const digit = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (digit < 0) return null;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  const out = Uint8Array.from(bytes);
  if (expectedLength !== undefined && out.length !== expectedLength) return null;
  return encodeBase64(out) === value ? out : null;
}

// ---------- 转录编码（纯字节，无密码学） ----------

/** 纯 JS UTF-8 编码（不依赖 TextEncoder，保证 Node / 浏览器 / 打包产物字节一致） */
function utf8(value: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return Uint8Array.from(out);
}

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function field(name: string, value: Uint8Array): Uint8Array {
  const nameBytes = utf8(name);
  return concat([uint32(nameBytes.length), nameBytes, uint32(value.length), value]);
}

function encodeStringList(values: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [uint32(values.length)];
  for (const value of values) {
    const bytes = utf8(value);
    parts.push(uint32(bytes.length), bytes);
  }
  return concat(parts);
}

/** 校验通过的握手（字段已严格校验、公钥与 nonce 已解码为字节） */
export interface RemoteE2eeHandshake {
  hello: RemoteE2eeHello;
  ready: RemoteE2eeReady;
  clientPublicKey: Uint8Array;
  clientNonce: Uint8Array;
  desktopPublicKey: Uint8Array;
  desktopNonce: Uint8Array;
}

function contextsEqual(left: RemoteE2eeContext, right: RemoteE2eeContext): boolean {
  return (
    left.protocol === right.protocol &&
    left.initiator === right.initiator &&
    left.responder === right.responder &&
    left.transport === right.transport &&
    (left.relayHostId ?? "") === (right.relayHostId ?? "")
  );
}

/**
 * 严格校验一次握手：exact key set（schema strict）、nonce 回显、上下文一致、
 * 公钥 / nonce 为规范 base64 且长度正确。任一不满足返回 null。
 */
export function validateRemoteE2eeHandshake(helloValue: unknown, readyValue: unknown): RemoteE2eeHandshake | null {
  const hello = RemoteE2eeHelloSchema.safeParse(helloValue);
  const ready = RemoteE2eeReadySchema.safeParse(readyValue);
  if (!hello.success || !ready.success) return null;
  if (ready.data.clientNonceB64 !== hello.data.clientNonceB64) return null;
  if (!contextsEqual(hello.data.context, ready.data.context)) return null;

  const clientPublicKey = decodeCanonicalBase64(hello.data.clientPublicKeyB64, REMOTE_E2EE_KEY_LENGTH);
  const clientNonce = decodeCanonicalBase64(hello.data.clientNonceB64, REMOTE_E2EE_NONCE_LENGTH);
  const desktopPublicKey = decodeCanonicalBase64(ready.data.desktopPublicKeyB64, REMOTE_E2EE_KEY_LENGTH);
  const desktopNonce = decodeCanonicalBase64(ready.data.desktopNonceB64, REMOTE_E2EE_NONCE_LENGTH);
  if (!clientPublicKey || !clientNonce || !desktopPublicKey || !desktopNonce) return null;

  return {
    hello: hello.data,
    ready: ready.data,
    clientPublicKey,
    clientNonce,
    desktopPublicKey,
    desktopNonce
  };
}

/**
 * 握手转录：domain + hello/ready 的全部字段，按「uint32BE(名长) ‖ 名 ‖ uint32BE(值长) ‖ 值」编码。
 * 任何一方改了字段、顺序或能力选择，转录哈希都会变。
 * 必须在 validateRemoteE2eeHandshake 通过后调用（nonce 回显已由校验保证一致）。
 */
export function encodeRemoteE2eeTranscript(handshake: RemoteE2eeHandshake): Uint8Array {
  const { hello, ready, clientPublicKey, clientNonce, desktopPublicKey, desktopNonce } = handshake;
  const contextFields = (prefix: string, context: RemoteE2eeContext): Uint8Array[] => [
    field(`${prefix}.context.protocol`, utf8(context.protocol)),
    field(`${prefix}.context.initiator`, utf8(context.initiator)),
    field(`${prefix}.context.responder`, utf8(context.responder)),
    field(`${prefix}.context.transport`, utf8(context.transport)),
    field(`${prefix}.context.relay-host-id`, utf8(context.relayHostId ?? ""))
  ];

  const parts: Uint8Array[] = [
    field("domain", utf8(REMOTE_E2EE_TRANSCRIPT_DOMAIN)),
    field("mobile-to-desktop.type", utf8(hello.type)),
    field("mobile-to-desktop.version", uint32(hello.v)),
    field("mobile-to-desktop.client-public-key", clientPublicKey),
    field("mobile-to-desktop.client-nonce", clientNonce),
    field("mobile-to-desktop.capabilities.framing", encodeNumberList(hello.capabilities.framing)),
    field("mobile-to-desktop.capabilities.payload-kinds", encodeStringList(hello.capabilities.payloadKinds)),
    field("mobile-to-desktop.client-protocol-version", uint32(hello.clientProtocolVersion)),
    ...contextFields("mobile-to-desktop", hello.context),
    field("desktop-to-mobile.type", utf8(ready.type)),
    field("desktop-to-mobile.version", uint32(ready.v)),
    field("desktop-to-mobile.desktop-public-key", desktopPublicKey),
    field("desktop-to-mobile.client-nonce-echo", clientNonce),
    field("desktop-to-mobile.desktop-nonce", desktopNonce),
    field("desktop-to-mobile.selection.framing", uint32(ready.selection.framing)),
    field("desktop-to-mobile.selection.payload-kinds", encodeStringList(ready.selection.payloadKinds)),
    field("desktop-to-mobile.host-protocol-version", uint32(ready.hostProtocolVersion)),
    field("desktop-to-mobile.min-client-protocol-version", uint32(ready.minClientProtocolVersion)),
    field("desktop-to-mobile.capabilities", encodeStringList(ready.capabilities)),
    ...contextFields("desktop-to-mobile", ready.context)
  ];
  return concat(parts);
}

function encodeNumberList(values: readonly number[]): Uint8Array {
  return concat([uint32(values.length), ...values.map((value) => uint32(value))]);
}

/** 帧头（同时用作 AES-GCM 的 AAD）：sessionId(32) ‖ direction(1) ‖ payloadKind(1) ‖ counter(uint64BE) */
export function encodeRemoteE2eeHeader(
  sessionId: Uint8Array,
  direction: RemoteE2eeDirection,
  payloadKind: RemoteE2eePayloadKind,
  counter: bigint
): Uint8Array {
  if (sessionId.length !== REMOTE_E2EE_SESSION_ID_LENGTH) throw new Error("sessionId 长度非法");
  const header = new Uint8Array(REMOTE_E2EE_HEADER_LENGTH);
  header.set(sessionId, 0);
  header[REMOTE_E2EE_SESSION_ID_LENGTH] = direction === "mobile-to-desktop" ? 0 : 1;
  header[REMOTE_E2EE_SESSION_ID_LENGTH + 1] = payloadKind === "text" ? 0 : 1;
  let remaining = counter;
  for (let index = 7; index >= 0; index--) {
    header[REMOTE_E2EE_SESSION_ID_LENGTH + 2 + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return header;
}

/** 12 字节 IV：sessionId[0..2] ‖ version ‖ (direction<<1 | payloadKind) ‖ counter(uint64BE) */
export function encodeRemoteE2eeIv(
  sessionId: Uint8Array,
  direction: RemoteE2eeDirection,
  payloadKind: RemoteE2eePayloadKind,
  counter: bigint
): Uint8Array {
  const iv = new Uint8Array(REMOTE_E2EE_IV_LENGTH);
  iv[0] = sessionId[0];
  iv[1] = sessionId[1];
  iv[2] = REMOTE_E2EE_FRAME_VERSION;
  iv[3] = ((direction === "mobile-to-desktop" ? 0 : 1) << 1) | (payloadKind === "text" ? 0 : 1);
  let remaining = counter;
  for (let index = 7; index >= 0; index--) {
    iv[4 + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return iv;
}
