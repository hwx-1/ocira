import { createHash, randomUUID } from "node:crypto";
import type { PlatformProfile } from "@myagent/protocol-sdk";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { daemonConfig } from "../../config.js";
import { compatibleBase, httpsOrigin, platformName } from "./platform-api.js";

export const DEFAULT_PLATFORM_ACCOUNT_ID = "default";

export interface SavedPlatformProfile extends PlatformProfile {
  id: string;
}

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

function parseSavedProfileEntry(raw: Record<string, unknown>): SavedPlatformProfile {
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : DEFAULT_PLATFORM_ACCOUNT_ID;
  return { id, ...parsePlatformProfile(raw) };
}

// Records from earlier Lark-only releases have no authMethod or user-defined label.
const saved = z.object({
  id: z.string().trim().min(1).default(DEFAULT_PLATFORM_ACCOUNT_ID),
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
export type SavedPlatformSession = Omit<z.output<typeof saved>, "id"> & { id?: string };
export type SavedPlatformAccount = z.output<typeof saved>;

const savedBundle = z.object({
  version: z.literal(2),
  accounts: z.array(saved)
});

function parseStoredSessions(raw: string): SavedPlatformAccount[] {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed && typeof parsed === "object" && "accounts" in parsed) {
    return savedBundle.parse(parsed).accounts;
  }
  return [saved.parse(parsed)];
}

function serializeSessions(sessions: SavedPlatformAccount[]): string {
  const normalized = sessions.map((item) => saved.parse(item));
  if (normalized.length === 1 && normalized[0].id === DEFAULT_PLATFORM_ACCOUNT_ID) {
    const { id: _id, ...legacy } = normalized[0];
    return JSON.stringify(legacy);
  }
  return JSON.stringify({ version: 2, accounts: normalized });
}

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
    const first = this.readProfiles(owner)[0];
    if (!first) return undefined;
    const { id: _id, ...profile } = first;
    return profile;
  }

  readProfiles(owner: string): SavedPlatformProfile[] {
    const path = join(this.home, "platform-" + this.scope(owner) + ".json");
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && "accounts" in parsed && Array.isArray((parsed as { accounts: unknown }).accounts)) {
      return ((parsed as { accounts: Record<string, unknown>[] }).accounts).map(parseSavedProfileEntry);
    }
    return [parseSavedProfileEntry(parsed as Record<string, unknown>)];
  }

  writeProfile(owner: string, profile?: PlatformProfile) {
    this.writeProfiles(owner, profile ? [{ id: DEFAULT_PLATFORM_ACCOUNT_ID, ...profile }] : []);
  }

  writeProfiles(owner: string, profiles: SavedPlatformProfile[]) {
    if (!owner) throw new Error("请先登录 Ocira");
    const path = join(this.home, "platform-" + this.scope(owner) + ".json");
    if (!profiles.length) return rmSync(path, { force: true });
    const normalized = profiles.map((p) => parseSavedProfileEntry({ ...p }));
    const data = normalized.length === 1 && normalized[0].id === DEFAULT_PLATFORM_ACCOUNT_ID
      ? JSON.stringify({
          platformName: normalized[0].platformName,
          authMethod: normalized[0].authMethod,
          apiOrigin: normalized[0].apiOrigin,
          webOrigin: normalized[0].webOrigin
        })
      : JSON.stringify({ version: 2, accounts: normalized });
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

  read(owner: string): Promise<SavedPlatformAccount | undefined> {
    return this.readAll(owner).then((list) => list[0]);
  }

  readAll(owner: string): Promise<SavedPlatformAccount[]> {
    return this.run(owner, async (_path, key) => {
      if (!key) return [];
      const value = await this.secrets().get(key);
      if (!value) throw new Error("无法读取已保存的登录");
      return parseStoredSessions(value);
    });
  }

  save(owner: string, session: SavedPlatformSession) {
    return this.saveAll(owner, [saved.parse({ ...session, id: session.id ?? DEFAULT_PLATFORM_ACCOUNT_ID })]);
  }

  saveAll(owner: string, sessions: SavedPlatformAccount[]) {
    if (!sessions.length) return this.remove(owner);
    return this.run(owner, async (path, existing, scope) => {
      const ref = randomUUID();
      const key = existing ?? this.key(scope, ref);
      const secrets = this.secrets();
      await secrets.set({ ...key, value: serializeSessions(sessions), persist: "local" });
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
