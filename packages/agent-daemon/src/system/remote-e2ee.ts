import fs from "node:fs";
import path from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject
} from "node:crypto";
import {
  REMOTE_E2EE_INFO_LABEL,
  REMOTE_E2EE_IV_LENGTH,
  REMOTE_E2EE_KEY_LENGTH,
  REMOTE_E2EE_KEY_SCHEDULE_LENGTH,
  REMOTE_E2EE_NONCE_LENGTH,
  REMOTE_E2EE_OFFLINE_INFO_LABEL,
  REMOTE_E2EE_OFFLINE_SALT_LABEL,
  REMOTE_E2EE_SALT_LABEL,
  REMOTE_E2EE_TAG_LENGTH,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_MIN_CLIENT_PROTOCOL_VERSION,
  OfflineSealedEnvelopeSchema,
  RemoteE2eeAuthSchema,
  RemoteE2eeAuthenticatedSchema,
  RemoteE2eeHelloSchema,
  RemoteE2eeReadySchema,
  decodeCanonicalBase64,
  encodeBase64,
  encodeRemoteE2eeHeader,
  encodeRemoteE2eeIv,
  encodeRemoteE2eeTranscript,
  validateRemoteE2eeHandshake,
  type OfflineSealedEnvelope,
  type RemoteE2eeAuth,
  type RemoteE2eeAuthenticated,
  type RemoteE2eeDirection,
  type RemoteE2eeHello,
  type RemoteE2eePayloadKind,
  type RemoteE2eeReady,
  type RemoteE2eeRejectReason
} from "@myagent/protocol-sdk";
import { hostCapabilities } from "./remote-capabilities.js";

/**
 * 宿主侧端到端加密 v2（node:crypto 实现）：
 * - 宿主长期 X25519 密钥对落 ~/.myagent/remote-host-key.json（0600），配对时把公钥放进链接 #pk= 供客户端 pin；
 * - 每次连接与客户端做 e2ee_hello / e2ee_ready 握手，转录绑定后用 HKDF-SHA256 派生双向密钥与 sessionId；
 * - 数据帧头绑定方向 / 类型 / 严格递增 counter（无重放、无乱序）。
 */

const KEY_FILE = "remote-host-key.json";

export interface HostKey {
  publicKey: Uint8Array;
  privateKey: KeyObject;
  /** 公钥指纹（sha256 的 base64url 前 16 字符），桌面端展示与核对用 */
  fingerprint: string;
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: toBase64Url(raw) }, format: "jwk" });
}

function privateKeyFromRaw(raw: Uint8Array, publicRaw: Uint8Array): KeyObject {
  return createPrivateKey({
    key: { kty: "OKP", crv: "X25519", d: toBase64Url(raw), x: toBase64Url(publicRaw) },
    format: "jwk"
  });
}

function fingerprintOf(publicKey: Uint8Array): string {
  return createHash("sha256").update(publicKey).digest("base64url").slice(0, 16);
}

/** 读取或首次生成宿主长期密钥（与 remote.json 分离存放，避免配对撤销时误删） */
export function loadOrCreateHostKey(homeDir: string): HostKey {
  const file = path.join(homeDir, KEY_FILE);
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { publicKeyB64?: string; privateKeyB64?: string };
      const publicKey = parsed.publicKeyB64 ? decodeCanonicalBase64(parsed.publicKeyB64, REMOTE_E2EE_KEY_LENGTH) : null;
      const privateRaw = parsed.privateKeyB64
        ? decodeCanonicalBase64(parsed.privateKeyB64, REMOTE_E2EE_KEY_LENGTH)
        : null;
      if (publicKey && privateRaw) {
        return { publicKey, privateKey: privateKeyFromRaw(privateRaw, publicKey), fingerprint: fingerprintOf(publicKey) };
      }
    } catch {
      // 文件损坏：重新生成（新公钥会让旧 v2 配对失效，客户端需重新配对）
    }
  }

  const pair = generateKeyPairSync("x25519");
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x?: string };
  const privateJwk = pair.privateKey.export({ format: "jwk" }) as { d?: string };
  if (!publicJwk.x || !privateJwk.d) throw new Error("生成 X25519 密钥失败");
  const publicKey = Uint8Array.from(Buffer.from(publicJwk.x, "base64url"));
  const privateRaw = Uint8Array.from(Buffer.from(privateJwk.d, "base64url"));

  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, publicKeyB64: encodeBase64(publicKey), privateKeyB64: encodeBase64(privateRaw) }, null, 2),
    { encoding: "utf8", mode: 0o600 }
  );
  return { publicKey, privateKey: privateKeyFromRaw(privateRaw, publicKey), fingerprint: fingerprintOf(publicKey) };
}

/** 读取宿主长期公钥（不生成），用于 status 展示 */
export function readHostKeyFingerprint(homeDir: string): string | null {
  const file = path.join(homeDir, KEY_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { publicKeyB64?: string };
    const publicKey = parsed.publicKeyB64 ? decodeCanonicalBase64(parsed.publicKeyB64, REMOTE_E2EE_KEY_LENGTH) : null;
    return publicKey ? fingerprintOf(publicKey) : null;
  } catch {
    return null;
  }
}

export interface SessionKeys {
  mobileToDesktopKey: Uint8Array;
  desktopToMobileKey: Uint8Array;
  sessionId: Uint8Array;
  transcriptHash: Uint8Array;
}

function sha256(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(bytes).digest());
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function label(labelText: string): Uint8Array {
  return Uint8Array.from(Buffer.from(labelText, "utf8"));
}

/** HKDF-SHA256(shared, salt, info, 96) → 双向密钥 + sessionId（与客户端逐字节一致） */
export function deriveSessionKeys(args: {
  sharedSecret: Uint8Array;
  transcript: Uint8Array;
  clientNonce: Uint8Array;
  desktopNonce: Uint8Array;
}): SessionKeys {
  const transcriptHash = sha256(args.transcript);
  const salt = sha256(concatBytes([label(REMOTE_E2EE_SALT_LABEL), args.clientNonce, args.desktopNonce]));
  const info = concatBytes([label(REMOTE_E2EE_INFO_LABEL), transcriptHash]);
  const expanded = new Uint8Array(
    hkdfSync("sha256", Buffer.from(args.sharedSecret), Buffer.from(salt), Buffer.from(info), REMOTE_E2EE_KEY_SCHEDULE_LENGTH)
  );
  return {
    mobileToDesktopKey: expanded.slice(0, 32),
    desktopToMobileKey: expanded.slice(32, 64),
    sessionId: expanded.slice(64, 96),
    transcriptHash
  };
}

export interface SealArgs {
  key: Uint8Array;
  sessionId: Uint8Array;
  direction: RemoteE2eeDirection;
  payloadKind: RemoteE2eePayloadKind;
  counter: bigint;
  payload: Uint8Array;
}

/** 封装一帧：iv(12) ‖ ciphertext ‖ tag(16)，帧头作为 AAD */
export function sealFrame(args: SealArgs): Buffer {
  const iv = encodeRemoteE2eeIv(args.sessionId, args.direction, args.payloadKind, args.counter);
  const aad = encodeRemoteE2eeHeader(args.sessionId, args.direction, args.payloadKind, args.counter);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(args.key), Buffer.from(iv));
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(Buffer.from(args.payload)), cipher.final()]);
  return Buffer.concat([Buffer.from(iv), body, cipher.getAuthTag()]);
}

export interface OpenArgs extends Omit<SealArgs, "counter" | "payload"> {
  expectedCounter: bigint;
  frame: Uint8Array;
}

/** 解封一帧：IV 必须与 expectedCounter 推导值逐字节一致，否则直接拒（防重放 / 乱序 / 会话错位） */
export function openFrame(args: OpenArgs): Uint8Array | null {
  if (args.frame.length < REMOTE_E2EE_IV_LENGTH + REMOTE_E2EE_TAG_LENGTH) return null;
  const iv = encodeRemoteE2eeIv(args.sessionId, args.direction, args.payloadKind, args.expectedCounter);
  if (!timingSafeEqual(Buffer.from(args.frame.subarray(0, REMOTE_E2EE_IV_LENGTH)), Buffer.from(iv))) return null;
  const aad = encodeRemoteE2eeHeader(args.sessionId, args.direction, args.payloadKind, args.expectedCounter);
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(args.key), Buffer.from(iv));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(args.frame.subarray(args.frame.length - REMOTE_E2EE_TAG_LENGTH)));
  try {
    return Uint8Array.from(
      Buffer.concat([
        decipher.update(Buffer.from(args.frame.subarray(REMOTE_E2EE_IV_LENGTH, args.frame.length - REMOTE_E2EE_TAG_LENGTH))),
        decipher.final()
      ])
    );
  } catch {
    return null;
  }
}

export type HostSessionState = "await_hello" | "await_auth" | "ready";

export type HandshakeResult<T> = { kind: "ok"; value: T } | { kind: "reject"; reason: RemoteE2eeRejectReason };

export interface HostSessionOptions {
  hostKey: HostKey;
  pairingId: string;
  transport: "relay" | "direct";
  /** 本机在中继上的宿主 id：握手上下文必须与之一致，防止跨宿主重放 */
  relayHostId?: string;
}

/** 宿主侧单条连接的会话状态机：握手 → 密文通道内鉴权 → 业务帧 */
export class HostSession {
  public state: HostSessionState = "await_hello";
  private hello: RemoteE2eeHello | null = null;
  private keys: SessionKeys | null = null;
  private transcriptHashB64: string | null = null;
  private outboundCounter = 0n;
  private inboundCounter = 0n;

  constructor(private readonly options: HostSessionOptions) {}

  /** 处理 e2ee_hello（明文）：成功返回要回给客户端的 e2ee_ready */
  public handleHello(raw: unknown): HandshakeResult<RemoteE2eeReady> {
    if (this.state !== "await_hello") return { kind: "reject", reason: "malformed" };
    const parsed = RemoteE2eeHelloSchema.safeParse(raw);
    if (!parsed.success) return { kind: "reject", reason: "malformed" };
    const hello = parsed.data;

    if (hello.clientProtocolVersion < REMOTE_MIN_CLIENT_PROTOCOL_VERSION) {
      return { kind: "reject", reason: "client-too-old" };
    }
    if (hello.clientProtocolVersion > REMOTE_PROTOCOL_VERSION) {
      return { kind: "reject", reason: "server-too-old" };
    }
    if (!hello.capabilities.payloadKinds.includes("text")) {
      return { kind: "reject", reason: "unsupported-capability" };
    }
    // 上下文里的中继宿主 id 必须与本机一致（客户端从兑换结果拿到，防止跨宿主重放）
    if ((hello.context.relayHostId ?? "") !== (this.options.relayHostId ?? "")) {
      return { kind: "reject", reason: "bad-transcript" };
    }

    const clientPublicKey = decodeCanonicalBase64(hello.clientPublicKeyB64, REMOTE_E2EE_KEY_LENGTH);
    const clientNonce = decodeCanonicalBase64(hello.clientNonceB64, REMOTE_E2EE_NONCE_LENGTH);
    if (!clientPublicKey || !clientNonce) return { kind: "reject", reason: "malformed" };

    const desktopNonce = Uint8Array.from(randomBytes(REMOTE_E2EE_NONCE_LENGTH));
    const ready: RemoteE2eeReady = {
      type: "e2ee_ready",
      v: 2,
      desktopPublicKeyB64: encodeBase64(this.options.hostKey.publicKey),
      clientNonceB64: hello.clientNonceB64,
      desktopNonceB64: encodeBase64(desktopNonce),
      selection: { framing: 2, payloadKinds: ["text", "binary"] },
      hostProtocolVersion: REMOTE_PROTOCOL_VERSION,
      minClientProtocolVersion: REMOTE_MIN_CLIENT_PROTOCOL_VERSION,
      capabilities: hostCapabilities(),
      context: hello.context
    };

    // 用与客户端同一份校验器复核（nonce 回显 / 上下文一致 / 公钥长度），避免两端实现漂移
    const handshake = validateRemoteE2eeHandshake(hello, ready);
    if (!handshake) return { kind: "reject", reason: "malformed" };

    let sharedSecret: Uint8Array;
    try {
      sharedSecret = Uint8Array.from(
        diffieHellman({
          privateKey: this.options.hostKey.privateKey,
          publicKey: publicKeyFromRaw(handshake.clientPublicKey)
        })
      );
    } catch {
      return { kind: "reject", reason: "malformed" };
    }
    // X25519 低阶点会得到全零共享密钥，必须拒绝
    if (sharedSecret.every((byte) => byte === 0)) return { kind: "reject", reason: "malformed" };

    const transcript = encodeRemoteE2eeTranscript(handshake);
    this.keys = deriveSessionKeys({
      sharedSecret,
      transcript,
      clientNonce: handshake.clientNonce,
      desktopNonce: handshake.desktopNonce
    });
    this.hello = hello;
    this.transcriptHashB64 = encodeBase64(this.keys.transcriptHash);
    this.state = "await_auth";
    return { kind: "ok", value: ready };
  }

  /** 处理密文通道内的 e2ee_auth：必须回显本会话转录哈希且 pairingId 匹配 */
  public handleAuth(raw: unknown): HandshakeResult<RemoteE2eeAuthenticated> {
    if (this.state !== "await_auth" || !this.transcriptHashB64) return { kind: "reject", reason: "malformed" };
    const parsed = RemoteE2eeAuthSchema.safeParse(raw);
    if (!parsed.success) return { kind: "reject", reason: "malformed" };
    const auth: RemoteE2eeAuth = parsed.data;
    if (auth.transcriptHashB64 !== this.transcriptHashB64) return { kind: "reject", reason: "bad-transcript" };
    if (auth.pairingId !== this.options.pairingId) return { kind: "reject", reason: "bad-transcript" };
    this.state = "ready";
    return { kind: "ok", value: { type: "e2ee_authenticated", v: 2, transcriptHashB64: this.transcriptHashB64 } };
  }

  public get isReady(): boolean {
    return this.state === "ready";
  }

  public get transcriptHash(): string | null {
    return this.transcriptHashB64;
  }

  /** 宿主 → 客户端：封装一帧（counter 严格递增） */
  public seal(payload: Uint8Array, payloadKind: RemoteE2eePayloadKind = "text"): Buffer | null {
    if (!this.keys) return null;
    const frame = sealFrame({
      key: this.keys.desktopToMobileKey,
      sessionId: this.keys.sessionId,
      direction: "desktop-to-mobile",
      payloadKind,
      counter: this.outboundCounter,
      payload
    });
    this.outboundCounter += 1n;
    return frame;
  }

  /** 客户端 → 宿主：解封一帧，counter 必须精确等于期望值，成功才推进 */
  public open(frame: Uint8Array, payloadKind: RemoteE2eePayloadKind = "text"): Uint8Array | null {
    if (!this.keys) return null;
    const plaintext = openFrame({
      key: this.keys.mobileToDesktopKey,
      sessionId: this.keys.sessionId,
      direction: "mobile-to-desktop",
      payloadKind,
      expectedCounter: this.inboundCounter,
      frame
    });
    if (!plaintext) return null;
    this.inboundCounter += 1n;
    return plaintext;
  }
}

/** 供宿主把 v2 数据帧包进文本信封：{ v: 2, f: base64(帧字节) } */
export function frameEnvelope(frame: Uint8Array): string {
  return JSON.stringify({ v: 2, f: Buffer.from(frame).toString("base64") });
}

/** 解析客户端发来的 v2 数据帧信封 */
export function parseFrameEnvelope(raw: unknown): Uint8Array | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as { v?: unknown; f?: unknown };
  if (value.v !== 2 || typeof value.f !== "string") return null;
  try {
    return Uint8Array.from(Buffer.from(value.f, "base64"));
  } catch {
    return null;
  }
}

function deriveOfflineBoxKey(
  sharedSecret: Uint8Array,
  ephemeralPublicKey: Uint8Array,
  hostPublicKey: Uint8Array,
  pairingId: string
): Uint8Array {
  const salt = Buffer.concat([
    Buffer.from(REMOTE_E2EE_OFFLINE_SALT_LABEL, "utf8"),
    Buffer.from(ephemeralPublicKey),
    Buffer.from(hostPublicKey)
  ]);
  const info = Buffer.concat([
    Buffer.from(REMOTE_E2EE_OFFLINE_INFO_LABEL, "utf8"),
    Buffer.from(pairingId, "utf8")
  ]);
  return new Uint8Array(hkdfSync("sha256", sharedSecret, salt, info, REMOTE_E2EE_KEY_LENGTH));
}

function offlineBoxAad(pairingId: string, ephemeralPublicKey: Uint8Array, hostPublicKey: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from(pairingId, "utf8"),
    Buffer.from(ephemeralPublicKey),
    Buffer.from(hostPublicKey)
  ]);
}

/**
 * 离线零知识封包（非交互式 X25519 临时-静态 ECDH + HKDF-SHA256 + AES-256-GCM）：
 * 无需桌面宿主在线握手，仅凭配对时 pin 下的宿主长期公钥即可加密离线指令；中继全程不可见明文。
 */
export function sealOfflineCommand(
  hostPublicKeyB64: string,
  pairingId: string,
  plaintextJson: string
): OfflineSealedEnvelope {
  const hostPub = decodeCanonicalBase64(hostPublicKeyB64, REMOTE_E2EE_KEY_LENGTH);
  if (!hostPub) throw new Error("宿主长期公钥格式非法");
  const eph = generateKeyPairSync("x25519");
  const ephJwk = eph.publicKey.export({ format: "jwk" }) as { x?: string };
  if (!ephJwk.x) throw new Error("生成临时 X25519 密钥失败");
  const ephPub = Uint8Array.from(Buffer.from(ephJwk.x, "base64url"));
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyFromRaw(hostPub) });
  const key = deriveOfflineBoxKey(shared, ephPub, hostPub, pairingId);
  const iv = randomBytes(REMOTE_E2EE_IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(offlineBoxAad(pairingId, ephPub, hostPub));
  const body = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
  const ct = Buffer.concat([body, cipher.getAuthTag()]);
  return {
    v: 1,
    ephemeralPublicKeyB64: encodeBase64(ephPub),
    ivB64: encodeBase64(iv),
    ciphertextB64: encodeBase64(ct),
    pairingId
  };
}

/**
 * 宿主侧解封离线零知识信封：校验配对绑定、AAD 与认证标签，篡改或错配对立即返回 null。
 */
export function openOfflineCommand(
  hostKey: HostKey,
  rawEnvelope: unknown,
  expectedPairingId?: string
): string | null {
  const parsed = OfflineSealedEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) return null;
  const envelope = parsed.data;
  if (expectedPairingId && envelope.pairingId !== expectedPairingId) return null;

  const ephPub = decodeCanonicalBase64(envelope.ephemeralPublicKeyB64, REMOTE_E2EE_KEY_LENGTH);
  const iv = decodeCanonicalBase64(envelope.ivB64, REMOTE_E2EE_IV_LENGTH);
  const raw = decodeCanonicalBase64(envelope.ciphertextB64);
  if (!ephPub || !iv || !raw || raw.length < REMOTE_E2EE_TAG_LENGTH) return null;

  try {
    const shared = diffieHellman({ privateKey: hostKey.privateKey, publicKey: publicKeyFromRaw(ephPub) });
    const key = deriveOfflineBoxKey(shared, ephPub, hostKey.publicKey, envelope.pairingId);
    const body = raw.subarray(0, raw.length - REMOTE_E2EE_TAG_LENGTH);
    const tag = raw.subarray(raw.length - REMOTE_E2EE_TAG_LENGTH);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(offlineBoxAad(envelope.pairingId, ephPub, hostKey.publicKey));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
