import { gcm } from "@noble/ciphers/aes.js";
import { getRandomBytes, randomUUID } from "expo-crypto";
import { fromBase64Url, toBase64Url, utf8Decode, utf8Encode } from "./bytes";

/**
 * 远控端到端加密：AES-256-GCM，密文与 auth tag 拼接（与桌面宿主 / 浏览器 WebCrypto 布局一致）。
 * 密钥只来自配对链接的 # 片段，中继拿不到明文。
 */

export interface RelayFrame {
  /** 中继自己的控制帧（peer 上下线 / 鉴权失败） */
  sys?: string;
  online?: boolean;
  message?: string;
  /** 以下为端到端密文帧 */
  v?: number;
  iv?: string;
  ct?: string;
}

export function importPairingKey(raw: string): Uint8Array {
  const key = fromBase64Url(raw);
  if (key.length !== 32) throw new Error("配对密钥长度非法");
  return key;
}

export function sealFrame(key: Uint8Array, plaintext: string): RelayFrame {
  const iv = getRandomBytes(12);
  const ct = gcm(key, iv).encrypt(utf8Encode(plaintext));
  return { v: 1, iv: toBase64Url(iv), ct: toBase64Url(ct) };
}

export function openFrame(key: Uint8Array, frame: RelayFrame): string {
  if (!frame.iv || !frame.ct) throw new Error("密文帧缺少 iv / ct");
  return utf8Decode(gcm(key, fromBase64Url(frame.iv)).decrypt(fromBase64Url(frame.ct)));
}

export function newRequestId(): string {
  return randomUUID();
}
