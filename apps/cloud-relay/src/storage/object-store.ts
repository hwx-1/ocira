import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * 私有对象存储抽象。
 *
 * objectKey 是全局唯一的存储键，不包含用户可控的文件名；用户/附件归属由
 * cloud_attachments 与鉴权路由校验。put 的 userId 仅用于确保调用方传入了
 * 已认证用户，不会改变 objectKey 的实际路径。
 */
export interface ObjectStore {
  put(userId: string, objectKey: string, body: Buffer, contentType: string): Promise<void>;
  get(objectKey: string): Promise<Buffer>;
  /** 删除不存在的对象应视为成功（与 OSS DELETE 的幂等语义一致）。 */
  delete(objectKey: string): Promise<void>;
  signGet(objectKey: string, ttlSeconds?: number): Promise<string>;
}

export type ObjectStoreDriver = "local" | "oss";

export interface ObjectStoreConfig {
  driver: ObjectStoreDriver;
  /** local 驱动的私有根目录。 */
  localDir?: string;
  region?: string;
  endpoint?: string;
  bucket?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
}

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SIGN_TTL_SECONDS = 300;
export const MAX_SIGN_TTL_SECONDS = 3600;
export const LOCAL_OBJECT_CONTENT_PREFIX = "/v1/objects";

export type CanonicalImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type CanonicalImageExtension = "png" | "jpg" | "webp" | "gif";

export interface ValidatedImage {
  mimeType: CanonicalImageMimeType;
  ext: CanonicalImageExtension;
  /** ext 的同义字段，方便不同路由命名习惯。 */
  extension: CanonicalImageExtension;
  size: number;
}

export class ObjectStoreValidationError extends Error {
  constructor(
    public readonly code:
      | "INVALID_USER_ID"
      | "INVALID_OBJECT_KEY"
      | "INVALID_TTL"
      | "INVALID_IMAGE"
      | "IMAGE_TOO_LARGE",
    message: string
  ) {
    super(message);
    this.name = "ObjectStoreValidationError";
  }
}

/** 对象键只允许安全的 ASCII 字符；点号、反斜杠、百分号、绝对路径均拒绝。 */
export function validateObjectKey(objectKey: unknown): asserts objectKey is string {
  if (typeof objectKey !== "string" || objectKey.length === 0 || objectKey.length > 1024) {
    throw new ObjectStoreValidationError("INVALID_OBJECT_KEY", "对象键长度必须为 1–1024 个字符");
  }
  if (
    objectKey.startsWith("/") ||
    objectKey.endsWith("/") ||
    objectKey.includes("//") ||
    !/^[A-Za-z0-9/._-]+$/.test(objectKey)
  ) {
    throw new ObjectStoreValidationError("INVALID_OBJECT_KEY", "对象键包含非法字符或路径");
  }
  const segments = objectKey.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new ObjectStoreValidationError("INVALID_OBJECT_KEY", "对象键不能包含空路径段或相对路径跳转");
  }
}

function assertUserId(userId: string): void {
  if (typeof userId !== "string" || userId.length === 0 || userId.length > 256) {
    throw new ObjectStoreValidationError("INVALID_USER_ID", "必须提供有效的已认证用户 ID");
  }
}

function normalizeTtl(ttlSeconds: number | undefined): number {
  const ttl = ttlSeconds ?? DEFAULT_SIGN_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_SIGN_TTL_SECONDS) {
    throw new ObjectStoreValidationError(
      "INVALID_TTL",
      `签名有效期必须为 1–${MAX_SIGN_TTL_SECONDS} 秒`
    );
  }
  return ttl;
}

/**
 * 本地开发驱动：对象权限 0600，目录权限 0700，写入同目录临时文件后原子 rename。
 * 不提供公共静态目录；HTTP 层必须先鉴权，再调用 get() 输出内容。
 */
export class LocalPrivateObjectStore implements ObjectStore {
  private readonly root: string;

  constructor(directory: string) {
    if (typeof directory !== "string" || directory.trim().length === 0) {
      throw new Error("local 对象存储缺少 localDir 配置");
    }
    this.root = path.resolve(directory);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  public async put(
    userId: string,
    objectKey: string,
    body: Buffer,
    _contentType: string
  ): Promise<void> {
    assertUserId(userId);
    const target = this.resolvePath(objectKey);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });

    // 唯一临时文件配合 "wx" 防符号链接抢占；rename 保证读者不会看到半写入文件。
    const temporary = `${target}.${randomUUID()}.tmp`;
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(temporary, "wx", 0o600);
      await handle.writeFile(body);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, target);
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  public async get(objectKey: string): Promise<Buffer> {
    return fs.readFile(this.resolvePath(objectKey));
  }

  public async delete(objectKey: string): Promise<void> {
    try {
      await fs.unlink(this.resolvePath(objectKey));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /**
   * 返回给路由层的内部相对 URI，不是可直接公开访问的签名 URL。
   * expires 仅作约定；路由仍必须验证登录、附件/头像归属及有效期。
   */
  public async signGet(objectKey: string, ttlSeconds?: number): Promise<string> {
    validateObjectKey(objectKey);
    const ttl = normalizeTtl(ttlSeconds);
    const expires = Math.floor(Date.now() / 1000) + ttl;
    const encodedKey = objectKey.split("/").map(encodeURIComponent).join("/");
    return `${LOCAL_OBJECT_CONTENT_PREFIX}/${encodedKey}?expires=${expires}`;
  }

  private resolvePath(objectKey: string): string {
    validateObjectKey(objectKey);
    const target = path.resolve(this.root, ...objectKey.split("/"));
    const rootPrefix = this.root.endsWith(path.sep) ? this.root : `${this.root}${path.sep}`;
    if (!target.startsWith(rootPrefix)) {
      throw new ObjectStoreValidationError("INVALID_OBJECT_KEY", "对象路径越出存储根目录");
    }
    return target;
  }
}

interface AliyunOssSettings {
  region?: string;
  endpoint?: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
}

interface AliyunOssPutOptions {
  mime: string;
}

interface AliyunOssGetResult {
  content?: unknown;
}

/** ali-oss 只声明本项目用到的最小结构，避免 any 与未安装类型阻塞编译。 */
interface AliyunOssClient {
  put(name: string, body: Buffer, options: AliyunOssPutOptions): Promise<unknown>;
  get(name: string): Promise<AliyunOssGetResult>;
  delete(name: string): Promise<unknown>;
  signatureUrl(
    name: string,
    options: { method: "GET"; expires: number }
  ): string;
}

interface AliyunOssConstructor {
  new (options: {
    region?: string;
    endpoint?: string;
    bucket: string;
    accessKeyId: string;
    accessKeySecret: string;
    secure: boolean;
  }): AliyunOssClient;
}

const aliOssModuleName = "ali-oss";
let aliOssConstructorPromise: Promise<AliyunOssConstructor> | undefined;

async function loadAliOssConstructor(): Promise<AliyunOssConstructor> {
  if (aliOssConstructorPromise) return aliOssConstructorPromise;

  aliOssConstructorPromise = (async () => {
    try {
      // 使用变量说明符做可选动态加载：未安装 ali-oss 时不影响 local 驱动和 tsc。
      const imported: unknown = await import(aliOssModuleName);
      const exported =
        typeof imported === "object" && imported !== null && "default" in imported
          ? (imported as { default: unknown }).default
          : imported;
      if (typeof exported !== "function") {
        throw new Error("ali-oss 模块没有可构造的默认导出");
      }
      return exported as AliyunOssConstructor;
    } catch (error) {
      throw new Error(
        "OSS 驱动需要可选依赖 ali-oss；请在 apps/cloud-relay 安装 ali-oss 与 @types/ali-oss 后重试",
        { cause: error }
      );
    }
  })();

  // 允许安装依赖或修正模块加载问题后的后续调用重试。
  aliOssConstructorPromise.catch(() => {
    aliOssConstructorPromise = undefined;
  });
  return aliOssConstructorPromise;
}

/**
 * 阿里云 OSS 私有 Bucket 驱动。不会发送公共 ACL，对象继承 Bucket 的私有设置。
 * Node SDK 的短时 GET 签名方法为 signatureUrl（不是 signUrl）。
 */
export class AliyunOssObjectStore implements ObjectStore {
  private readonly settings: AliyunOssSettings;
  private clientPromise?: Promise<AliyunOssClient>;

  constructor(config: ObjectStoreConfig) {
    this.settings = resolveOssSettings(config);
  }

  public async put(
    userId: string,
    objectKey: string,
    body: Buffer,
    contentType: string
  ): Promise<void> {
    assertUserId(userId);
    validateObjectKey(objectKey);
    const client = await this.client();
    await client.put(objectKey, body, { mime: contentType });
  }

  public async get(objectKey: string): Promise<Buffer> {
    validateObjectKey(objectKey);
    const client = await this.client();
    const result = await client.get(objectKey);
    const content = result.content;
    if (Buffer.isBuffer(content)) return content;
    if (content instanceof Uint8Array) return Buffer.from(content);
    if (content instanceof ArrayBuffer) return Buffer.from(content);
    if (typeof content === "string") return Buffer.from(content);
    throw new Error("ali-oss get 返回了无法识别的对象内容");
  }

  public async delete(objectKey: string): Promise<void> {
    validateObjectKey(objectKey);
    const client = await this.client();
    await client.delete(objectKey);
  }

  public async signGet(objectKey: string, ttlSeconds?: number): Promise<string> {
    validateObjectKey(objectKey);
    const ttl = normalizeTtl(ttlSeconds);
    const client = await this.client();
    return client.signatureUrl(objectKey, { method: "GET", expires: ttl });
  }

  private async client(): Promise<AliyunOssClient> {
    if (!this.clientPromise) {
      this.clientPromise = loadAliOssConstructor().then((Oss) => new Oss({
        region: this.settings.region,
        endpoint: this.settings.endpoint,
        bucket: this.settings.bucket,
        accessKeyId: this.settings.accessKeyId,
        accessKeySecret: this.settings.accessKeySecret,
        secure: true
      }));
      this.clientPromise.catch(() => {
        this.clientPromise = undefined;
      });
    }
    return this.clientPromise;
  }
}

function resolveOssSettings(config: ObjectStoreConfig): AliyunOssSettings {
  const missing: string[] = [];
  const region = config.region?.trim();
  const endpoint = config.endpoint?.trim();
  const bucket = config.bucket?.trim();
  const accessKeyId = config.accessKeyId?.trim();
  const accessKeySecret = config.accessKeySecret?.trim();

  if (!region && !endpoint) missing.push("region 或 endpoint");
  if (!bucket) missing.push("bucket");
  if (!accessKeyId) missing.push("accessKeyId");
  if (!accessKeySecret) missing.push("accessKeySecret");

  if (missing.length > 0) {
    throw new Error(`OSS 对象存储配置不完整：缺少 ${missing.join("、")}`);
  }

  return {
    region: region || undefined,
    endpoint: endpoint || undefined,
    bucket: bucket as string,
    accessKeyId: accessKeyId as string,
    accessKeySecret: accessKeySecret as string
  };
}

export function createObjectStore(config: ObjectStoreConfig): ObjectStore {
  if (config.driver === "local") {
    return new LocalPrivateObjectStore(config.localDir as string);
  }
  if (config.driver === "oss") {
    return new AliyunOssObjectStore(config);
  }
  throw new Error(`不支持的对象存储驱动：${String(config.driver)}`);
}

function matchesAscii(bytes: Buffer, offset: number, expected: string): boolean {
  if (offset + expected.length > bytes.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * 只相信真实文件头，不使用调用方声明的 mimeType 判定类型。
 * maxBytes 可下调用于配额或测试，但不能越过 8 MiB 硬上限。
 */
export function validateImage(input: {
  mimeType: string;
  bytes: Buffer | Uint8Array;
  maxBytes?: number;
}): ValidatedImage {
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
  const requestedLimit = input.maxBytes ?? MAX_IMAGE_BYTES;
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit <= 0) {
    throw new ObjectStoreValidationError("INVALID_IMAGE", "图片大小上限无效");
  }
  const limit = Math.min(MAX_IMAGE_BYTES, requestedLimit);

  if (bytes.length > limit) {
    throw new ObjectStoreValidationError(
      "IMAGE_TOO_LARGE",
      `图片大小超过 ${limit} 字节上限`
    );
  }

  let detected: Omit<ValidatedImage, "size" | "extension"> | undefined;

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    detected = { mimeType: "image/png", ext: "png" };
  } else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    detected = { mimeType: "image/jpeg", ext: "jpg" };
  } else if (
    bytes.length >= 6 &&
    (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a"))
  ) {
    detected = { mimeType: "image/gif", ext: "gif" };
  } else if (
    bytes.length >= 12 &&
    matchesAscii(bytes, 0, "RIFF") &&
    matchesAscii(bytes, 8, "WEBP")
  ) {
    detected = { mimeType: "image/webp", ext: "webp" };
  }

  if (!detected) {
    throw new ObjectStoreValidationError(
      "INVALID_IMAGE",
      "文件内容不是受支持的 PNG/JPEG/WebP/GIF 图片"
    );
  }

  return {
    ...detected,
    extension: detected.ext,
    size: bytes.length
  };
}
