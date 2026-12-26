import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { daemonConfig } from "../../config.js";
import { httpsOrigin } from "./evose-api.js";

const saved = z.object({
  apiOrigin: z.string().transform(httpsOrigin),
  webOrigin: z.string().transform(httpsOrigin),
  token: z.string().min(1),
  corpId: z.string().min(1).optional()
});
export type SavedEvoseSession = z.output<typeof saved>;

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
export class EvoseSessionStore {
  private tail: Promise<void> = Promise.resolve();

  constructor(private home = daemonConfig.homeDir, private secrets = systemSecrets) {}

  private run<T>(owner: string, operation: (path: string, key: SecretKey | null, scope: string) => Promise<T>) {
    const task = this.tail.then(() => {
      const scope = createHash("sha256").update(JSON.stringify([resolve(this.home), owner])).digest("hex");
      const path = join(this.home, "evose-" + scope + ".ref");
      const ref = existsSync(path) ? readFileSync(path, "utf8") : "";
      const key = ref ? this.key(scope, z.string().uuid().parse(ref)) : null;
      return operation(path, key, scope);
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private key(scope: string, ref: string) {
    return { service: "com.myagent.desktop.evose", name: scope + "-" + ref };
  }

  read(owner: string) {
    return this.run(owner, async (_path, key) => {
      if (!key) return undefined;
      const value = await this.secrets().get(key);
      if (!value) throw new Error("无法读取已保存的登录");
      return saved.parse(JSON.parse(value));
    });
  }

  save(owner: string, session: SavedEvoseSession) {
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
