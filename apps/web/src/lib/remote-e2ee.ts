import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/**
 * Web 端到端加密 v2：X25519 + HKDF 用 noble（浏览器 WebCrypto 的 X25519 覆盖不稳），
 * AES-256-GCM 用 WebCrypto（支持 AAD）。字节布局与 packages/protocol-sdk/src/remote-e2ee.ts 逐字段一致。
 */

export const REMOTE_PROTOCOL_VERSION = 2;
export const REMOTE_MIN_CLIENT_PROTOCOL_VERSION = 2;
export const REMOTE_E2EE_PROTOCOL_ID = "myagent-remote";
export const REMOTE_E2EE_TRANSCRIPT_DOMAIN = "myagent-remote-e2ee/v2/transcript";
const SALT_LABEL = "myagent-remote-e2ee/v2/salt\0";
const INFO_LABEL = "myagent-remote-e2ee/v2/session\0";

const SESSION_ID_LENGTH = 32;
const HEADER_LENGTH = SESSION_ID_LENGTH + 1 + 1 + 8;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const NONCE_LENGTH = 32;
const KEY_SCHEDULE_LENGTH = 96;
const FRAME_VERSION = 2;

export type E2eeDirection = "mobile-to-desktop" | "desktop-to-mobile";
export type E2eePayloadKind = "text" | "binary";
export type E2eeRejectReason =
  | "malformed"
  | "bad-transcript"
  | "pin-mismatch"
  | "unsupported-capability"
  | "client-too-old"
  | "server-too-old"
  | "legacy-disabled";

export interface E2eeContext {
  protocol: string;
  initiator: string;
  responder: string;
  transport: "relay" | "direct";
  relayHostId?: string;
}

export interface E2eeHello {
  type: "e2ee_hello";
  v: 2;
  clientPublicKeyB64: string;
  clientNonceB64: string;
  capabilities: { framing: number[]; payloadKinds: E2eePayloadKind[] };
  clientProtocolVersion: number;
  clientAppVersion?: string;
  context: E2eeContext;
}

export interface E2eeReady {
  type: "e2ee_ready";
  v: 2;
  desktopPublicKeyB64: string;
  clientNonceB64: string;
  desktopNonceB64: string;
  selection: { framing: number; payloadKinds: E2eePayloadKind[] };
  hostProtocolVersion: number;
  minClientProtocolVersion: number;
  capabilities: string[];
  context: E2eeContext;
}

interface SessionKeys {
  mobileToDesktopKey: Uint8Array;
  desktopToMobileKey: Uint8Array;
  sessionId: Uint8Array;
  transcriptHash: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------- 规范 base64 ----------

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

export function decodeCanonicalBase64(value: string, expectedLength?: number): Uint8Array | null {
  if (typeof value !== "string" || value.length % 4 !== 0) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 61) break;
    const digit = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (digit < 0) return null;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  const bytes = Uint8Array.from(out);
  if (expectedLength !== undefined && bytes.length !== expectedLength) return null;
  return encodeBase64(bytes) === value ? bytes : null;
}

// ---------- 字节编码 ----------

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  bytes[0] = (value >>> 24) & 0xff;
  bytes[1] = (value >>> 16) & 0xff;
  bytes[2] = (value >>> 8) & 0xff;
  bytes[3] = value & 0xff;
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
  const nameBytes = encoder.encode(name);
  return concat([uint32(nameBytes.length), nameBytes, uint32(value.length), value]);
}

function encodeNumberList(values: readonly number[]): Uint8Array {
  return concat([uint32(values.length), ...values.map((value) => uint32(value))]);
}

function encodeStringList(values: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [uint32(values.length)];
  for (const value of values) {
    const bytes = encoder.encode(value);
    parts.push(uint32(bytes.length), bytes);
  }
  return concat(parts);
}

function contextFields(prefix: string, context: E2eeContext): Uint8Array[] {
  return [
    field(`${prefix}.context.protocol`, encoder.encode(context.protocol)),
    field(`${prefix}.context.initiator`, encoder.encode(context.initiator)),
    field(`${prefix}.context.responder`, encoder.encode(context.responder)),
    field(`${prefix}.context.transport`, encoder.encode(context.transport)),
    field(`${prefix}.context.relay-host-id`, encoder.encode(context.relayHostId ?? ""))
  ];
}

export function encodeTranscript(args: {
  hello: E2eeHello;
  ready: E2eeReady;
  clientPublicKey: Uint8Array;
  clientNonce: Uint8Array;
  desktopPublicKey: Uint8Array;
  desktopNonce: Uint8Array;
}): Uint8Array {
  const { hello, ready } = args;
  return concat([
    field("domain", encoder.encode(REMOTE_E2EE_TRANSCRIPT_DOMAIN)),
    field("mobile-to-desktop.type", encoder.encode(hello.type)),
    field("mobile-to-desktop.version", uint32(hello.v)),
    field("mobile-to-desktop.client-public-key", args.clientPublicKey),
    field("mobile-to-desktop.client-nonce", args.clientNonce),
    field("mobile-to-desktop.capabilities.framing", encodeNumberList(hello.capabilities.framing)),
    field("mobile-to-desktop.capabilities.payload-kinds", encodeStringList(hello.capabilities.payloadKinds)),
    field("mobile-to-desktop.client-protocol-version", uint32(hello.clientProtocolVersion)),
    ...contextFields("mobile-to-desktop", hello.context),
    field("desktop-to-mobile.type", encoder.encode(ready.type)),
    field("desktop-to-mobile.version", uint32(ready.v)),
    field("desktop-to-mobile.desktop-public-key", args.desktopPublicKey),
    field("desktop-to-mobile.client-nonce-echo", args.clientNonce),
    field("desktop-to-mobile.desktop-nonce", args.desktopNonce),
    field("desktop-to-mobile.selection.framing", uint32(ready.selection.framing)),
    field("desktop-to-mobile.selection.payload-kinds", encodeStringList(ready.selection.payloadKinds)),
    field("desktop-to-mobile.host-protocol-version", uint32(ready.hostProtocolVersion)),
    field("desktop-to-mobile.min-client-protocol-version", uint32(ready.minClientProtocolVersion)),
    field("desktop-to-mobile.capabilities", encodeStringList(ready.capabilities)),
    ...contextFields("desktop-to-mobile", ready.context)
  ]);
}

export function encodeHeader(
  sessionId: Uint8Array,
  direction: E2eeDirection,
  payloadKind: E2eePayloadKind,
  counter: bigint
): Uint8Array {
  const header = new Uint8Array(HEADER_LENGTH);
  header.set(sessionId, 0);
  header[SESSION_ID_LENGTH] = direction === "mobile-to-desktop" ? 0 : 1;
  header[SESSION_ID_LENGTH + 1] = payloadKind === "text" ? 0 : 1;
  let remaining = counter;
  for (let index = 7; index >= 0; index--) {
    header[SESSION_ID_LENGTH + 2 + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return header;
}

export function encodeIv(
  sessionId: Uint8Array,
  direction: E2eeDirection,
  payloadKind: E2eePayloadKind,
  counter: bigint
): Uint8Array {
  const iv = new Uint8Array(IV_LENGTH);
  iv[0] = sessionId[0];
  iv[1] = sessionId[1];
  iv[2] = FRAME_VERSION;
  iv[3] = ((direction === "mobile-to-desktop" ? 0 : 1) << 1) | (payloadKind === "text" ? 0 : 1);
  let remaining = counter;
  for (let index = 7; index >= 0; index--) {
    iv[4 + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return iv;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parseContext(value: unknown): E2eeContext | null {
  if (!isRecord(value)) return null;
  const keys = ["protocol", "initiator", "responder", "transport"];
  if ("relayHostId" in value) keys.push("relayHostId");
  if (!hasExactKeys(value, keys)) return null;
  if (value.protocol !== REMOTE_E2EE_PROTOCOL_ID || value.initiator !== "mobile" || value.responder !== "desktop") {
    return null;
  }
  if (value.transport !== "relay" && value.transport !== "direct") return null;
  if ("relayHostId" in value && typeof value.relayHostId !== "string") return null;
  if (value.transport === "direct" && "relayHostId" in value) return null;
  return {
    protocol: value.protocol,
    initiator: value.initiator,
    responder: value.responder,
    transport: value.transport,
    ...(typeof value.relayHostId === "string" ? { relayHostId: value.relayHostId } : {})
  };
}

function parseReady(value: unknown): E2eeReady | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      "type",
      "v",
      "desktopPublicKeyB64",
      "clientNonceB64",
      "desktopNonceB64",
      "selection",
      "hostProtocolVersion",
      "minClientProtocolVersion",
      "capabilities",
      "context"
    ])
  ) {
    return null;
  }
  if (value.type !== "e2ee_ready" || value.v !== 2) return null;
  if (typeof value.desktopPublicKeyB64 !== "string" || typeof value.clientNonceB64 !== "string") return null;
  if (typeof value.desktopNonceB64 !== "string") return null;
  if (typeof value.hostProtocolVersion !== "number" || typeof value.minClientProtocolVersion !== "number") return null;
  if (!Array.isArray(value.capabilities) || value.capabilities.some((item) => typeof item !== "string")) return null;
  if (!isRecord(value.selection) || !hasExactKeys(value.selection, ["framing", "payloadKinds"])) return null;
  if (value.selection.framing !== 2 || !Array.isArray(value.selection.payloadKinds)) return null;
  const payloadKinds = value.selection.payloadKinds.filter(
    (kind): kind is E2eePayloadKind => kind === "text" || kind === "binary"
  );
  if (payloadKinds.length !== value.selection.payloadKinds.length || payloadKinds.length === 0) return null;
  const context = parseContext(value.context);
  if (!context) return null;
  return {
    type: "e2ee_ready",
    v: 2,
    desktopPublicKeyB64: value.desktopPublicKeyB64,
    clientNonceB64: value.clientNonceB64,
    desktopNonceB64: value.desktopNonceB64,
    selection: { framing: 2, payloadKinds },
    hostProtocolVersion: value.hostProtocolVersion,
    minClientProtocolVersion: value.minClientProtocolVersion,
    capabilities: value.capabilities as string[],
    context
  };
}

export function deriveSessionKeys(args: {
  sharedSecret: Uint8Array;
  transcript: Uint8Array;
  clientNonce: Uint8Array;
  desktopNonce: Uint8Array;
}): SessionKeys {
  const transcriptHash = sha256(args.transcript);
  const salt = sha256(concat([encoder.encode(SALT_LABEL), args.clientNonce, args.desktopNonce]));
  const info = concat([encoder.encode(INFO_LABEL), transcriptHash]);
  const expanded = hkdf(sha256, args.sharedSecret, salt, info, KEY_SCHEDULE_LENGTH);
  return {
    mobileToDesktopKey: expanded.slice(0, 32),
    desktopToMobileKey: expanded.slice(32, 64),
    sessionId: expanded.slice(64, 96),
    transcriptHash
  };
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as unknown as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function sealFrame(args: {
  key: Uint8Array;
  sessionId: Uint8Array;
  direction: E2eeDirection;
  payloadKind: E2eePayloadKind;
  counter: bigint;
  payload: Uint8Array;
}): Promise<Uint8Array> {
  const iv = encodeIv(args.sessionId, args.direction, args.payloadKind, args.counter);
  const aad = encodeHeader(args.sessionId, args.direction, args.payloadKind, args.counter);
  const cryptoKey = await importAesKey(args.key);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource, additionalData: aad as unknown as BufferSource, tagLength: 128 },
    cryptoKey,
    args.payload as unknown as BufferSource
  );
  return concat([iv, new Uint8Array(sealed)]);
}

export async function openFrame(args: {
  key: Uint8Array;
  sessionId: Uint8Array;
  direction: E2eeDirection;
  payloadKind: E2eePayloadKind;
  expectedCounter: bigint;
  frame: Uint8Array;
}): Promise<Uint8Array | null> {
  if (args.frame.length < IV_LENGTH + TAG_LENGTH) return null;
  const iv = encodeIv(args.sessionId, args.direction, args.payloadKind, args.expectedCounter);
  if (!equalBytes(args.frame.subarray(0, IV_LENGTH), iv)) return null;
  const aad = encodeHeader(args.sessionId, args.direction, args.payloadKind, args.expectedCounter);
  try {
    const cryptoKey = await importAesKey(args.key);
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as unknown as BufferSource, additionalData: aad as unknown as BufferSource, tagLength: 128 },
      cryptoKey,
      args.frame.subarray(IV_LENGTH) as unknown as BufferSource
    );
    return new Uint8Array(opened);
  } catch {
    return null;
  }
}

export function frameEnvelope(frame: Uint8Array): string {
  return JSON.stringify({ v: 2, f: encodeBase64(frame) });
}

export function parseFrameEnvelope(raw: unknown): Uint8Array | null {
  if (!isRecord(raw)) return null;
  if (raw.v !== 2 || typeof raw.f !== "string") return null;
  return decodeCanonicalBase64(raw.f);
}

export type AcceptResult = { ok: true; capabilities: string[] } | { ok: false; reason: E2eeRejectReason };

export class ClientSession {
  private keys: SessionKeys | null = null;
  private transcriptHashB64: string | null = null;
  private outboundCounter = 0n;
  private inboundCounter = 0n;

  private constructor(
    private readonly secretKey: Uint8Array,
    private readonly pinnedHostPublicKey: Uint8Array,
    private readonly clientNonce: Uint8Array,
    readonly hello: E2eeHello
  ) {}

  static create(args: {
    pinnedHostPublicKeyB64: string;
    transport: "relay" | "direct";
    relayHostId?: string;
    clientAppVersion?: string;
    /** 注入固定密钥 / nonce（跨实现向量校验用）；缺省随机生成 */
    clientSecretKey?: Uint8Array;
    clientNonce?: Uint8Array;
  }): ClientSession {
    const pinned = decodeCanonicalBase64(args.pinnedHostPublicKeyB64, KEY_LENGTH);
    if (!pinned) throw new Error("配对链接里的宿主公钥不是规范编码的 32 字节");
    const secretKey = args.clientSecretKey ?? x25519.utils.randomSecretKey();
    const publicKey = x25519.getPublicKey(secretKey);
    const clientNonce = args.clientNonce ?? crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
    const hello: E2eeHello = {
      type: "e2ee_hello",
      v: 2,
      clientPublicKeyB64: encodeBase64(publicKey),
      clientNonceB64: encodeBase64(clientNonce),
      capabilities: { framing: [2], payloadKinds: ["text", "binary"] },
      clientProtocolVersion: REMOTE_PROTOCOL_VERSION,
      ...(args.clientAppVersion ? { clientAppVersion: args.clientAppVersion } : {}),
      context: {
        protocol: REMOTE_E2EE_PROTOCOL_ID,
        initiator: "mobile",
        responder: "desktop",
        transport: args.transport,
        ...(args.relayHostId ? { relayHostId: args.relayHostId } : {})
      }
    };
    return new ClientSession(secretKey, pinned, clientNonce, hello);
  }

  get isReady(): boolean {
    return this.transcriptHashB64 !== null;
  }

  get transcriptHash(): string {
    if (!this.transcriptHashB64) throw new Error("握手尚未完成");
    return this.transcriptHashB64;
  }

  acceptReady(raw: unknown): AcceptResult {
    const ready = parseReady(raw);
    if (!ready) return { ok: false, reason: "malformed" };
    if (ready.clientNonceB64 !== this.hello.clientNonceB64) return { ok: false, reason: "bad-transcript" };
    const context = this.hello.context;
    if (
      ready.context.protocol !== context.protocol ||
      ready.context.initiator !== context.initiator ||
      ready.context.responder !== context.responder ||
      ready.context.transport !== context.transport ||
      (ready.context.relayHostId ?? "") !== (context.relayHostId ?? "")
    ) {
      return { ok: false, reason: "bad-transcript" };
    }
    if (!ready.selection.payloadKinds.includes("text")) return { ok: false, reason: "unsupported-capability" };
    if (ready.minClientProtocolVersion > this.hello.clientProtocolVersion) return { ok: false, reason: "client-too-old" };
    if (ready.hostProtocolVersion < this.hello.clientProtocolVersion) return { ok: false, reason: "server-too-old" };

    const desktopPublicKey = decodeCanonicalBase64(ready.desktopPublicKeyB64, KEY_LENGTH);
    const desktopNonce = decodeCanonicalBase64(ready.desktopNonceB64, NONCE_LENGTH);
    const clientPublicKey = decodeCanonicalBase64(this.hello.clientPublicKeyB64, KEY_LENGTH);
    if (!desktopPublicKey || !desktopNonce || !clientPublicKey) return { ok: false, reason: "malformed" };
    if (!equalBytes(desktopPublicKey, this.pinnedHostPublicKey)) return { ok: false, reason: "pin-mismatch" };

    let sharedSecret: Uint8Array;
    try {
      sharedSecret = x25519.getSharedSecret(this.secretKey, desktopPublicKey);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (sharedSecret.every((byte) => byte === 0)) return { ok: false, reason: "malformed" };

    const transcript = encodeTranscript({
      hello: this.hello,
      ready,
      clientPublicKey,
      clientNonce: this.clientNonce,
      desktopPublicKey,
      desktopNonce
    });
    this.keys = deriveSessionKeys({
      sharedSecret,
      transcript,
      clientNonce: this.clientNonce,
      desktopNonce
    });
    this.transcriptHashB64 = encodeBase64(this.keys.transcriptHash);
    return { ok: true, capabilities: ready.capabilities };
  }

  async sealAuth(pairingId: string): Promise<Uint8Array | null> {
    return this.seal(encoder.encode(JSON.stringify({ type: "e2ee_auth", v: 2, transcriptHashB64: this.transcriptHash, pairingId })));
  }

  acceptAuthenticated(plaintext: Uint8Array): boolean {
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(plaintext));
    } catch {
      return false;
    }
    if (!isRecord(value) || !hasExactKeys(value, ["type", "v", "transcriptHashB64"])) return false;
    return value.type === "e2ee_authenticated" && value.v === 2 && value.transcriptHashB64 === this.transcriptHash;
  }

  async seal(payload: Uint8Array, payloadKind: E2eePayloadKind = "text"): Promise<Uint8Array | null> {
    if (!this.keys) return null;
    const frame = await sealFrame({
      key: this.keys.mobileToDesktopKey,
      sessionId: this.keys.sessionId,
      direction: "mobile-to-desktop",
      payloadKind,
      counter: this.outboundCounter,
      payload
    });
    this.outboundCounter += 1n;
    return frame;
  }

  async open(frame: Uint8Array, payloadKind: E2eePayloadKind = "text"): Promise<Uint8Array | null> {
    if (!this.keys) return null;
    const plaintext = await openFrame({
      key: this.keys.desktopToMobileKey,
      sessionId: this.keys.sessionId,
      direction: "desktop-to-mobile",
      payloadKind,
      expectedCounter: this.inboundCounter,
      frame
    });
    if (!plaintext) return null;
    this.inboundCounter += 1n;
    return plaintext;
  }
}

const OFFLINE_SALT_LABEL = "myagent-remote-e2ee/offline-v1/salt\0";
const OFFLINE_INFO_LABEL = "myagent-remote-e2ee/offline-v1/box\0";

export interface OfflineSealedEnvelopeWeb {
  v: 1;
  ephemeralPublicKeyB64: string;
  ivB64: string;
  ciphertextB64: string;
  pairingId: string;
}

/**
 * 离线零知识封包（WebCrypto + noble X25519，与宿主 node:crypto openOfflineCommand 逐字节一致）。
 */
export async function sealOfflineCommandWeb(
  hostPublicKeyB64: string,
  pairingId: string,
  plaintextJson: string
): Promise<OfflineSealedEnvelopeWeb> {
  const hostPub = decodeCanonicalBase64(hostPublicKeyB64, KEY_LENGTH);
  if (!hostPub) throw new Error("宿主长期公钥格式非法");
  const ephPriv = x25519.utils.randomSecretKey();
  const ephPub = x25519.getPublicKey(ephPriv);
  const shared = x25519.getSharedSecret(ephPriv, hostPub);

  const enc = new TextEncoder();
  const saltPrefix = enc.encode(OFFLINE_SALT_LABEL);
  const salt = new Uint8Array(saltPrefix.length + ephPub.length + hostPub.length);
  salt.set(saltPrefix, 0);
  salt.set(ephPub, saltPrefix.length);
  salt.set(hostPub, saltPrefix.length + ephPub.length);

  const infoPrefix = enc.encode(OFFLINE_INFO_LABEL);
  const pairingBytes = enc.encode(pairingId);
  const info = new Uint8Array(infoPrefix.length + pairingBytes.length);
  info.set(infoPrefix, 0);
  info.set(pairingBytes, infoPrefix.length);

  const keyBytes = hkdf(sha256, shared, salt, info, KEY_LENGTH);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const aad = new Uint8Array(pairingBytes.length + ephPub.length + hostPub.length);
  aad.set(pairingBytes, 0);
  aad.set(ephPub, pairingBytes.length);
  aad.set(hostPub, pairingBytes.length + ephPub.length);

  const key = await crypto.subtle.importKey("raw", keyBytes as unknown as BufferSource, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource, additionalData: aad as unknown as BufferSource },
    key,
    enc.encode(plaintextJson) as unknown as BufferSource
  );
  return {
    v: 1,
    ephemeralPublicKeyB64: encodeBase64(ephPub),
    ivB64: encodeBase64(iv),
    ciphertextB64: encodeBase64(new Uint8Array(cipherBuf)),
    pairingId
  };
}
