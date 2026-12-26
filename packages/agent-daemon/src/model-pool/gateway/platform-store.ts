import { createHash, randomUUID } from "node:crypto";
import type { PlatformProfile } from "@myagent/protocol-sdk";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { daemonConfig } from "../../config.js";
import { compatibleBase, httpsOrigin, platformName } from "./platform-api.js";

/** The public profile can be saved without an active credential. Never serialize raw RPC input. */
export function parsePlatformProfile(raw: Record<string, unknown>): PlatformProfile {
  const authMethod = raw.authMethod;
  if (authMethod !== "apiKey" && authMethod !== "lark") throw new Error("请选择连接方式");
  return {
    authMethod, platformName: platformName(raw.platformName),
    apiOrigin: authMethod === "apiKey" ? compatibleBase(raw.apiOrigin) : httpsOrigin(raw.apiOrigin),
    webOrigin: authMethod === "apiKey" ? "" : httpsOrigin(raw.webOrigin)
  };
}

// Records from earlier Lark-only releases have no authMethod or user-defined label.
const saved = z.object({
  platformName: z.string().optional(),
  authMethod: z.enum(["lark", "apiKey"]).default("lark"),
  apiOrigin: z.string(),
  webOrigin: z.string(),
  token: z.string().min(1),
  accountRef: z.string().uuid().optional(),
  corpId: z.string().min(1).optional()
}).transform(data => {
  const keyed = data.authMethod === "apiKey";
  const apiOrigin = keyed ? compatibleBase(data.apiOrigin) : httpsOrigin(data.apiOrigin);
  return {
    ...data, apiOrigin, webOrigin: keyed ? "" : httpsOrigin(data.webOrigin),
    platformName: data.platformName ? platformName(data.platformName) : new URL(apiOrigin).hostname
  };
});
export type SavedPlatformSession = z.output<typeof saved>;

interface SecretKey { service: string; name: string }
interface Secrets {
  get(key: SecretKey): Promise<string | null>;
  set(key: SecretKey & { value: string; persist: "local" }): Promise<void>;
  delete(key: SecretKey): Promise<boolean>;
}

// Packaged desktop engines run under Bun. Never fall back to a plaintext token in Node.
function systemSecrets() {
  const secrets = (globalThis as { Bun?: { secrets?: Secrets } }).Bun?.secrets;
  if (!secrets) throw new Error("系统凭据存储不可用");
  return secrets;
}

/** Only an opaque reference lives in the profile. A logout unlinks it before OS cleanup,
 * so even a locked keychain cannot revive a signed-out session. Serialize mutations with reads. */
export class PlatformSessionStore {
  private tail: Promise<void> = Promise.resolve();

  constructor(private home = daemonConfig.homeDir, private secrets = systemSecrets) {}

  private scope(owner: string) {
    return createHash("sha256").update(JSON.stringify([resolve(this.home), owner])).digest("hex");
  }

  readProfile(owner: string): PlatformProfile | undefined {
    const path = join(this.home, "platform-" + this.scope(owner) + ".json");
    if (!existsSync(path)) return;
    return parsePlatformProfile(JSON.parse(readFileSync(path, "utf8")));
  }

  writeProfile(owner: string, profile?: PlatformProfile) {
    if (!owner) throw new Error("请先登录 Ocira");
    const path = join(this.home, "platform-" + this.scope(owner) + ".json");
    if (!profile) return rmSync(path, { force: true });
    const data = JSON.stringify(parsePlatformProfile({ ...profile }));
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID();
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
  }

  private run<T>(owner: string, operation: (path: string, key: SecretKey | null, scope: string) => Promise<T>) {
    const task = this.tail.then(() => {
      const scope = this.scope(owner);
      // Respect existing keychain ACLs and references. New connections use the generic namespace.
      const legacy = join(this.home, "evose-" + scope + ".ref");
      const path = existsSync(legacy) ? legacy : join(this.home, "platform-" + scope + ".ref");
      const ref = existsSync(path) ? readFileSync(path, "utf8") : "";
      const key = ref ? this.key(scope, z.string().uuid().parse(ref), path === legacy) : null;
      return operation(path, key, scope);
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private key(scope: string, ref: string, legacy = false) {
    return { service: legacy ? "com.myagent.desktop.evose" : "com.myagent.desktop.platform", name: scope + "-" + ref };
  }

  read(owner: string) {
    return this.run(owner, async (_path, key) => {
      if (!key) return undefined;
      const value = await this.secrets().get(key);
      if (!value) throw new Error("无法读取已保存的登录");
      return saved.parse(JSON.parse(value));
    });
  }

  save(owner: string, session: SavedPlatformSession) {
    return this.run(owner, async (path, existing, scope) => {
      const ref = randomUUID();
      const key = existing ?? this.key(scope, ref);
      const secrets = this.secrets();
      await secrets.set({ ...key, value: JSON.stringify(saved.parse(session)), persist: "local" });
      if (existing) return;
      try {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        writeFileSync(path, ref, { flag: "wx", mode: 0o600 });
      } catch (error) {
        await secrets.delete(key).catch(() => undefined);
        throw error;
      }
    });
  }

  remove(owner: string) {
    return this.run(owner, async (path, key) => {
      if (!key) return;
      try { unlinkSync(path); }
      finally { await this.secrets().delete(key); }
    });
  }
}
