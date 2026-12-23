import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { relayConfig } from "../config.js";

/** 密码 / Token 原语：与 daemon 本地鉴权同规格（scrypt 加盐 + SHA-256 摘要） */

const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, Buffer.from(saltHex, "hex"), SCRYPT_KEYLEN).toString("hex");
}

export function newSalt(): string {
  return randomBytes(16).toString("hex");
}

export function verifyPassword(password: string, saltHex: string, expectedHex: string): boolean {
  const candidate = Buffer.from(hashPassword(password, saltHex), "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function randomNumericCode(digits = 6): string {
  let out = "";
  const buf = randomBytes(digits);
  for (let i = 0; i < digits; i++) out += String(buf[i] % 10);
  return out;
}

/** 一次性配对码：去掉易混淆字符的 8 位字母数字（约 1.1e12 组合，配合限流与试错上限防爆破） */
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function randomPairingCode(length = 8): string {
  let out = "";
  const buf = randomBytes(length);
  for (let i = 0; i < length; i++) out += PAIRING_ALPHABET[buf[i] % PAIRING_ALPHABET.length];
  return out;
}

// ---------- accessToken（JWT, HS256） ----------

const jwtKey = new TextEncoder().encode(relayConfig.jwtSecret);

export interface AccessTokenClaims {
  sub: string;
  email: string;
  phone?: string;
}

export async function signAccessToken(userId: string, email: string, phone?: string | null): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + relayConfig.accessTokenTtlMs;
  const payload: Record<string, string> = { email };
  if (phone) payload.phone = phone;
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer("myagent-cloud-relay")
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(jwtKey);
  return { token, expiresAt };
}

export async function verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey, { issuer: "myagent-cloud-relay" });
    if (!payload.sub || typeof payload.email !== "string") return null;
    const phone = typeof payload.phone === "string" && payload.phone ? payload.phone : undefined;
    return { sub: payload.sub, email: payload.email, ...(phone ? { phone } : {}) };
  } catch {
    return null;
  }
}