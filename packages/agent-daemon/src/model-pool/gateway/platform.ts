import { platformFetch } from "./platform-network.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PlatformAccountStatus, PlatformChoice, PlatformProfile, PlatformStatus } from "@myagent/protocol-sdk";
import { PlatformExpired, httpsOrigin, parseModels, quotaSchema, requestHeaders, sdk, platformName, compatibleBase, listKeyModels } from "./platform-api.js";
import {
  DEFAULT_PLATFORM_ACCOUNT_ID,
  parsePlatformProfile,
  PlatformSessionStore,
  type SavedPlatformAccount,
  type SavedPlatformProfile
} from "./platform-store.js";
import type { ModelPoolState } from "./state.js";

type PlatformOwner = { kind: "active"; key: string } | { kind: "expired" | "signed-out" };

interface Pending extends PlatformProfile {
  accountId: string;
  state: string;
  authAppId: string;
  expires: number;
  owner: string;
}

interface Session extends SavedPlatformAccount {
  owner: string;
  organizations: PlatformChoice[];
  preferredCorp?: string;
  member?: string;
  quota?: PlatformStatus["quota"];
  scope: AbortController;
  error?: string;
  generation: number;
}

export type PlatformStoreAdapter = Pick<
  PlatformSessionStore,
  "read" | "save" | "remove" | "readProfile" | "writeProfile"
> & Partial<Pick<PlatformSessionStore, "readAll" | "saveAll" | "readProfiles" | "writeProfiles">>;

const id = z.union([z.string().min(1), z.number().int().safe().transform(String)]);
const channels = z.array(z.object({ provider: z.string(), auth_app_id: id, display_name: z.string() }));
const organizations = z.array(z.object({ id, name: z.string() }));
const member = z.object({ id, name: z.string().nullish() });
const profile = z.object({ user: member.omit({ id: true }), staff: member });

function publicProfile({ platformName, authMethod, apiOrigin, webOrigin }: PlatformProfile): PlatformProfile {
  return { platformName, authMethod, apiOrigin, webOrigin };
}

function emptyProfile(): PlatformProfile {
  return { apiOrigin: "", webOrigin: "", authMethod: "lark", platformName: "" };
}

const storageWarnings = {
  read: process.platform === "darwin"
    ? "无法读取已保存的平台登录。请解锁钥匙串后重试。确认是 Ocira 的 agent-daemon 请求访问时，可选「始终允许」以保留授权。"
    : "无法读取已保存的平台登录。请允许 Ocira 访问系统凭据后重试。",
  save: "未能保存平台登录，请检查系统凭据存储。当前会话仍可使用。",
  remove: "无法完全清除已保存的登录，请检查系统凭据存储。"
};

/** The engine owns the credentials. The renderer only receives public status and the live catalog. */
export class PlatformConnection {
  private pending?: Pending;
  private sessions = new Map<string, Session>();
  private profiles = new Map<string, SavedPlatformProfile>();
  private accountNotices = new Map<string, { error?: string; requiresLogin?: boolean }>();
  private generation = 0;
  private error?: string;
  onChange?: () => void;

  private activeOwner?: string;
  private suspendedOwner?: string;
  private restored?: Promise<void>;
  private storageFailure?: keyof typeof storageWarnings;
  private get storageWarning() {
    return this.storageFailure && storageWarnings[this.storageFailure];
  }
  private requiresLogin = false;

  constructor(
    private pool: ModelPoolState,
    private binding: () => PlatformOwner,
    private store: PlatformStoreAdapter = new PlatformSessionStore()
  ) {}

  private owner() {
    const current = this.binding();
    return current.kind === "active" ? current.key : "";
  }

  private writeAllProfiles(owner: string) {
    const list = Array.from(this.profiles.values());
    if (this.store.writeProfiles) {
      this.store.writeProfiles(owner, list);
    } else if (list.length > 0) {
      this.store.writeProfile(owner, publicProfile(list[0]));
    } else {
      this.store.writeProfile(owner);
    }
  }

  private async persistAll(owner: string, revision = this.generation) {
    const accounts: SavedPlatformAccount[] = Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      ...publicProfile(s),
      token: s.token,
      corpId: s.corpId,
      accountRef: s.accountRef
    }));
    try {
      if (!owner) throw new Error();
      if (this.store.saveAll) {
        await this.store.saveAll(owner, accounts);
      } else if (accounts.length > 0) {
        const primary = accounts[0];
        await this.store.save(owner, {
          ...publicProfile(primary),
          token: primary.token,
          corpId: primary.corpId,
          accountRef: primary.accountRef
        });
      } else {
        await this.store.remove(owner);
      }
      if (revision !== this.generation) return;
      this.writeAllProfiles(owner);
      if (revision === this.generation) this.storageFailure = undefined;
    } catch {
      if (revision === this.generation) {
        this.storageFailure = "save";
      }
    }
  }

  /** Share the initial read across startup and simultaneous desktop status requests. */
  restore() {
    this.checkOwner();
    const owner = this.activeOwner;
    if (!owner || this.sessions.size > 0 || this.pending) return this.restored ?? Promise.resolve();
    return this.restored ??= this.load(owner, ++this.generation);
  }

  private async load(owner: string, revision: number) {
    try {
      const storedProfiles = this.store.readProfiles
        ? this.store.readProfiles(owner)
        : (() => {
            const single = this.store.readProfile(owner);
            return single ? [{ id: DEFAULT_PLATFORM_ACCOUNT_ID, ...single }] : [];
          })();
      for (const p of storedProfiles) {
        this.profiles.set(p.id, p);
      }
    } catch {
      this.error = "平台配置无法读取，请重新配置。";
    }
    let savedList: SavedPlatformAccount[] = [];
    try {
      if (this.store.readAll) {
        savedList = await this.store.readAll(owner);
      } else {
        const single = await this.store.read(owner);
        if (single) savedList = [{ ...single, id: single.id ?? DEFAULT_PLATFORM_ACCOUNT_ID }];
      }
    } catch {
      if (revision === this.generation && owner === this.owner()) {
        this.storageFailure = "read";
      }
      return;
    }
    if (!savedList.length || revision !== this.generation || owner !== this.owner()) return;
    for (const saved of savedList) {
      const { corpId, ...credentials } = saved;
      this.profiles.set(saved.id, { id: saved.id, ...publicProfile(saved) });
      this.sessions.set(saved.id, {
        ...credentials,
        owner,
        organizations: [],
        preferredCorp: corpId,
        scope: new AbortController(),
        generation: 0
      });
    }
    this.storageFailure = undefined;
    await Promise.all(savedList.map((s) => this.refreshAccount(s.id)));
  }

  private clearAccountModels(accountId: string, resetScope = true) {
    const session = this.sessions.get(accountId);
    for (const ep of this.pool.endpoints) {
      if (ep.platformFetch && ep.platformAccountId === accountId) {
        this.pool.logicalModels.delete(ep.logicalModelId);
      }
    }
    this.pool.endpoints = this.pool.endpoints.filter(
      (ep) => !(ep.platformFetch && ep.platformAccountId === accountId)
    );
    if (resetScope) {
      this.pool.summaries.clear();
      if (session) {
        session.scope.abort();
        session.scope = new AbortController();
      }
    }
  }

  private clearAllModels() {
    for (const ep of this.pool.endpoints) {
      if (ep.platformFetch) this.pool.logicalModels.delete(ep.logicalModelId);
    }
    this.pool.endpoints = this.pool.endpoints.filter((ep) => !ep.platformFetch);
    this.pool.summaries.clear();
    for (const session of this.sessions.values()) {
      session.scope.abort();
      session.scope = new AbortController();
    }
  }

  async logout(error?: string, owner = this.activeOwner ?? this.owner(), accountId?: string) {
    const revision = ++this.generation;
    if (accountId) {
      this.clearAccountModels(accountId, true);
      this.sessions.delete(accountId);
      if (error) {
        this.accountNotices.set(accountId, { error, requiresLogin: true });
      } else {
        this.accountNotices.delete(accountId);
      }
      if (this.sessions.size === 0) {
        this.error = error;
        this.requiresLogin = Boolean(error);
      }
      this.restored = Promise.resolve();
      const op = owner
        ? (this.sessions.size > 0 ? this.persistAll(owner, revision) : this.store.remove(owner))
        : undefined;
      this.onChange?.();
      if (op) {
        try {
          await op;
        } catch {
          if (revision === this.generation) {
            this.storageFailure = "remove";
          }
        }
      }
      return;
    }

    this.detach(error);
    this.restored = Promise.resolve();
    await this.forgetSession(owner, revision);
  }

  // Teardown is synchronous, even if an OS credential read or removal is blocked.
  private detach(error?: string) {
    this.pending = undefined;
    this.clearAllModels();
    this.sessions.clear();
    this.accountNotices.clear();
    this.error = error;
    this.requiresLogin = !!error;
    this.storageFailure = undefined;
    this.restored = undefined;
  }

  private async forgetSession(owner: string, revision: number) {
    const removal = owner && this.store.remove(owner);
    this.onChange?.();
    try { await removal; }
    catch {
      if (revision === this.generation) this.storageFailure = "remove";
    }
  }

  /** A failed cloud refresh revokes live capabilities, not an independent platform login.
   * A subsequent explicit exit or switch still unlinks the previous keychain entry. */
  checkOwner() {
    const binding = this.binding();
    const next = binding.kind === "active" ? binding.key : "";
    const previous = this.activeOwner || this.suspendedOwner;
    const suspended = binding.kind === "expired" ? previous : undefined;
    if (this.activeOwner === next && this.suspendedOwner === suspended) return;
    const initialized = this.activeOwner !== undefined;
    this.activeOwner = next;
    this.suspendedOwner = suspended;
    if (!initialized) return;

    const revision = ++this.generation;
    this.profiles.clear();
    this.detach();
    if (previous && previous !== next && !suspended) {
      void this.forgetSession(previous, revision);
    } else {
      this.onChange?.();
    }
  }

  private buildAccountList(): PlatformAccountStatus[] {
    const ids = new Set<string>([...this.profiles.keys(), ...this.sessions.keys()]);
    const list: PlatformAccountStatus[] = [];
    for (const accountId of ids) {
      const session = this.sessions.get(accountId);
      const savedProfile = this.profiles.get(accountId);
      const notice = this.accountNotices.get(accountId);
      if (session) {
        list.push({
          id: accountId,
          linked: true,
          ...publicProfile(session),
          organizations: session.organizations,
          corpId: session.corpId,
          member: session.member,
          quota: session.quota,
          error: session.error,
          requiresLogin: false,
          storageWarning: this.storageWarning
        });
      } else if (savedProfile) {
        list.push({
          id: accountId,
          linked: false,
          ...publicProfile(savedProfile),
          organizations: [],
          error: notice?.error ?? (ids.size === 1 ? this.error : undefined),
          requiresLogin: notice?.requiresLogin ?? (ids.size === 1 ? this.requiresLogin : false),
          storageWarning: this.storageWarning
        });
      }
    }
    return list;
  }

  status(): PlatformStatus {
    this.checkOwner();
    const accounts = this.buildAccountList();
    const anyRequiresLogin = this.requiresLogin || accounts.some((acc) => acc.requiresLogin);
    const primary = accounts.find((acc) => acc.linked) ?? accounts[0];
    if (!primary) {
      return {
        ...emptyProfile(),
        linked: false,
        organizations: [],
        error: this.error,
        requiresLogin: anyRequiresLogin,
        storageWarning: this.storageWarning,
        accounts
      };
    }
    return {
      id: primary.id,
      linked: primary.linked,
      platformName: primary.platformName,
      authMethod: primary.authMethod,
      apiOrigin: primary.apiOrigin,
      webOrigin: primary.webOrigin,
      organizations: primary.organizations,
      corpId: primary.corpId,
      member: primary.member,
      quota: primary.quota,
      error: primary.error ?? this.error,
      requiresLogin: anyRequiresLogin,
      storageWarning: this.storageWarning,
      accounts
    };
  }

  private resolveTargetAccountId(input: Record<string, unknown>, allowCreateNew: boolean): string {
    const requested = typeof input.accountId === "string" && input.accountId.trim() ? input.accountId.trim() : undefined;
    if (requested) return requested;
    if (allowCreateNew && (input.createNew === true || input.createNew === "true")) {
      return this.profiles.size === 0 && this.sessions.size === 0
        ? DEFAULT_PLATFORM_ACCOUNT_ID
        : `acct-${randomUUID().slice(0, 8)}`;
    }
    return this.sessions.keys().next().value ?? this.profiles.keys().next().value ?? DEFAULT_PLATFORM_ACCOUNT_ID;
  }

  configure(input: Record<string, unknown>) {
    this.checkOwner();
    const accountId = this.resolveTargetAccountId(input, true);
    if (this.sessions.has(accountId)) throw new Error("更改连接方式或站点前，请先退出当前平台账号");
    const parsedProfile = parsePlatformProfile(input);
    if (!this.activeOwner) throw new Error("请先登录 Ocira");
    const previous = this.profiles.get(accountId);
    this.profiles.set(accountId, { id: accountId, ...parsedProfile });
    try {
      this.writeAllProfiles(this.activeOwner);
    } catch {
      if (previous) this.profiles.set(accountId, previous);
      else this.profiles.delete(accountId);
      throw new Error("未能保存平台配置，请检查本机数据目录");
    }
    ++this.generation;
    this.pending = undefined;
    this.accountNotices.delete(accountId);
    this.error = undefined;
    this.requiresLogin = Array.from(this.accountNotices.values()).some((n) => n.requiresLogin);
    this.onChange?.();
    return this.status();
  }

  async forget(accountId?: string) {
    this.checkOwner();
    const owner = this.activeOwner;
    if (accountId) {
      const previous = this.profiles.get(accountId);
      this.profiles.delete(accountId);
      this.accountNotices.delete(accountId);
      if (owner) {
        try {
          this.writeAllProfiles(owner);
        } catch {
          if (previous) this.profiles.set(accountId, previous);
          throw new Error("未能移除平台配置，请检查本机数据目录");
        }
      }
      await this.logout(undefined, owner, accountId);
      return this.status();
    }
    const backup = new Map(this.profiles);
    this.profiles.clear();
    this.accountNotices.clear();
    if (owner) {
      try {
        this.writeAllProfiles(owner);
      } catch {
        for (const [k, v] of backup) this.profiles.set(k, v);
        throw new Error("未能移除平台配置，请检查本机数据目录");
      }
    }
    await this.logout();
    return this.status();
  }

  async rename(raw: unknown, accountId?: string) {
    this.checkOwner();
    const targetId = accountId ?? (this.sessions.keys().next().value as string | undefined);
    const session = targetId ? this.sessions.get(targetId) : undefined;
    if (!session || !targetId) throw new Error("请先连接平台");
    const name = platformName(raw);
    for (const ep of this.pool.endpoints) {
      if (!ep.platformFetch || ep.platformAccountId !== targetId) continue;
      ep.platformName = name;
      const model = this.pool.logicalModels.get(ep.logicalModelId);
      if (model) model.displayName = (ep.platformModelName ?? ep.actualModelName).slice(0, 128);
    }
    session.platformName = name;
    this.profiles.set(targetId, { id: targetId, ...publicProfile(session) });
    await this.persistAll(session.owner);
    if (this.sessions.get(targetId) === session) this.onChange?.();
    return this.status();
  }

  async connectKey(input: Record<string, unknown>) {
    this.checkOwner();
    const name = platformName(input.platformName);
    const apiOrigin = compatibleBase(input.apiOrigin);
    const token = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!token || /[^!-~]/.test(token)) throw new Error("请填写有效的 API Key");
    const owner = this.owner();
    const accountId = this.resolveTargetAccountId(input, true);
    const revision = ++this.generation;
    this.pending = undefined;
    // A failed replacement must leave existing accounts and their credentials untouched.
    const models = await listKeyModels(apiOrigin, token);
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消连接");
    const session: Session = {
      id: accountId,
      platformName: name,
      authMethod: "apiKey",
      apiOrigin,
      webOrigin: "",
      owner,
      token,
      accountRef: randomUUID(),
      organizations: [],
      scope: new AbortController(),
      generation: 0
    };
    this.clearAccountModels(accountId, true);
    this.sessions.set(accountId, session);
    this.profiles.set(accountId, { id: accountId, ...publicProfile(session) });
    this.accountNotices.delete(accountId);
    this.requiresLogin = Array.from(this.accountNotices.values()).some((n) => n.requiresLogin);
    this.error = undefined;
    this.installModels(session, models);
    await this.persistAll(owner, revision);
    if (revision === this.generation) this.onChange?.();
    return this.status();
  }

  async begin(input: Record<string, unknown>) {
    this.checkOwner();
    const apiOrigin = httpsOrigin(input.apiOrigin);
    const webOrigin = httpsOrigin(input.webOrigin);
    const name = platformName(input.platformName);
    const owner = this.owner();
    const accountId = this.resolveTargetAccountId(input, true);
    const revision = ++this.generation;
    this.pending = undefined;
    const apps = (await sdk(apiOrigin, "auth-apps/login/enabled", channels))
      .filter((app) => app.provider === "lark");
    if (!apps.length) throw new Error("该平台尚未启用 Lark 登录");
    const app = input.channelId ? apps.find((item) => item.auth_app_id === input.channelId) : apps.length === 1 ? apps[0] : undefined;
    if (!app) return { channels: apps.map((item) => ({ id: item.auth_app_id, name: item.display_name })) };
    const state = randomUUID();
    const redirectUri = webOrigin + "/login";
    const params = new URLSearchParams({ state, redirect_uri: redirectUri });
    const path = "auth-apps/login/" + encodeURIComponent(app.auth_app_id) + "/authorize-url?" + params;
    const { authorize_url } = await sdk(apiOrigin, path, z.object({ authorize_url: z.string().url() }));
    const url = new URL(authorize_url);
    if (
      url.origin !== "https://accounts.larksuite.com" || url.username || url.password ||
      url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state ||
      url.searchParams.getAll("redirect_uri").length !== 1 || url.searchParams.get("redirect_uri") !== redirectUri
    ) {
      throw new Error("平台返回的 Lark 授权地址不匹配");
    }
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消登录");
    this.pending = {
      accountId,
      platformName: name,
      authMethod: "lark",
      apiOrigin,
      webOrigin,
      owner,
      state,
      authAppId: app.auth_app_id,
      expires: Date.now() + 300_000
    };
    return { authorizeUrl: authorize_url, redirectUri };
  }

  async complete(raw: unknown) {
    this.checkOwner();
    const pending = this.pending;
    this.pending = undefined;
    const revision = ++this.generation;
    if (!pending || Date.now() >= pending.expires) throw new Error("Lark 授权已过期，请重新登录");
    const { accountId, state, authAppId, webOrigin, apiOrigin, owner } = pending;
    let url: URL;
    try { url = new URL(String(raw)); } catch { throw new Error("Lark 回调地址无效"); }
    const query = url.searchParams;
    if (
      url.origin !== webOrigin || url.pathname !== "/login" || url.username || url.password || url.hash ||
      query.getAll("state").length !== 1 || query.get("state") !== state
    ) {
      throw new Error("Lark 授权校验失败，请重试");
    }
    if (query.has("error") || query.getAll("code").length !== 1 || !query.get("code")) {
      throw new Error("Lark 未授予登录权限");
    }
    const { access_token: token } = await sdk(apiOrigin, "auth-apps/login", z.object({ access_token: z.string().min(1) }), {
      body: { auth_app_id: authAppId, state, code: query.get("code"), redirect_uri: webOrigin + "/login" }
    });
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消登录");
    this.clearAccountModels(accountId, true);
    const prof = publicProfile(pending);
    const session: Session = {
      id: accountId,
      ...prof,
      owner,
      token,
      organizations: [],
      scope: new AbortController(),
      generation: 0
    };
    this.sessions.set(accountId, session);
    this.profiles.set(accountId, { id: accountId, ...prof });
    this.accountNotices.delete(accountId);
    this.requiresLogin = Array.from(this.accountNotices.values()).some((n) => n.requiresLogin);
    this.error = undefined;
    // Save as soon as the code is exchanged. A transient catalog failure must not cost another scan.
    await this.persistAll(owner, revision);
    this.checkOwner();
    if (this.sessions.get(accountId) !== session || revision !== this.generation) return this.status();
    return this.refreshAccount(accountId);
  }

  async refresh(requested?: string, accountId?: string): Promise<PlatformStatus> {
    this.checkOwner();
    if (!this.sessions.size) {
      // Only explicit refresh can retry a denied read. Consume the failure
      // before yielding so concurrent requests share restore()'s promise.
      if (this.storageFailure === "read" && !this.pending && this.activeOwner) {
        this.storageFailure = undefined;
        this.restored = undefined;
        await this.restore();
      } else {
        await this.restored;
      }
      return this.status();
    }
    if (accountId) {
      return this.refreshAccount(accountId, requested);
    }
    if (this.sessions.size === 1 || requested) {
      const firstId = this.sessions.keys().next().value as string | undefined;
      return firstId ? this.refreshAccount(firstId, requested) : this.status();
    }
    await Promise.all(Array.from(this.sessions.keys()).map((id) => this.refreshAccount(id)));
    return this.status();
  }

  private async refreshAccount(accountId: string, requested?: string): Promise<PlatformStatus> {
    this.checkOwner();
    const session = this.sessions.get(accountId);
    if (!session) return this.status();
    if (requested && !session.organizations.some((corp) => corp.id === requested)) {
      throw new Error("请选择当前账号所属的企业");
    }
    const revision = ++session.generation;
    const globalRev = this.generation;
    const { apiOrigin, token } = session;
    try {
      if (session.authMethod === "apiKey") {
        const models = await listKeyModels(apiOrigin, token);
        this.checkOwner();
        if (revision !== session.generation || this.sessions.get(accountId) !== session) return this.status();
        this.clearAccountModels(accountId, false);
        this.installModels(session, models);
        session.error = undefined;
        if (this.storageWarning) await this.persistAll(session.owner, globalRev);
        if (revision === session.generation) this.onChange?.();
        return this.status();
      }
      if (!session.organizations.length) {
        const corps = await sdk(apiOrigin, "corps/mine/list", organizations, { token });
        this.checkOwner();
        if (revision !== session.generation || this.sessions.get(accountId) !== session) return this.status();
        session.organizations = corps;
        session.error = corps.length ? undefined : "该账号没有可用的企业，请确认使用了正确的 Lark 账号";
      }
      const corps = session.organizations;
      const corpId = requested ?? session.corpId ?? session.preferredCorp ?? (corps.length === 1 ? corps[0].id : undefined);
      if (!corpId || !corps.some((corp) => corp.id === corpId)) {
        if (corpId) session.error = "上次使用的企业已不可用，请重新选择计费企业";
        this.onChange?.();
        return this.status();
      }
      const opts = { token, corpId };
      const [identity, rows, quota] = await Promise.all([
        sdk(apiOrigin, "users/mine/info", profile, opts),
        sdk(apiOrigin, "models", z.array(z.unknown()), opts),
        sdk(apiOrigin, "quota/mine/usage", quotaSchema, opts).catch((error) => {
          if (error instanceof PlatformExpired) throw error;
          return undefined; // Older private deployments may not expose the quota view.
        })
      ]);
      this.checkOwner();
      if (revision !== session.generation || this.sessions.get(accountId) !== session) return this.status();
      const models = parseModels(rows);
      const persistChoice = corpId !== session.preferredCorp || !!this.storageWarning;
      this.clearAccountModels(accountId, session.corpId !== corpId);
      session.preferredCorp = corpId;
      Object.assign(session, { corpId, member: identity.staff.name || identity.user.name, quota });
      session.error = models.length ? undefined : "该企业没有可用的对话模型，请检查平台权限";
      this.installModels(session, models, identity.staff.id);
      if (persistChoice) await this.persistAll(session.owner, globalRev);
      if (revision === session.generation) this.onChange?.();
    } catch (error) {
      this.checkOwner();
      if (revision !== session.generation || this.sessions.get(accountId) !== session) return this.status();
      if (error instanceof PlatformExpired) {
        await this.logout(error.message, session.owner, accountId);
      } else {
        session.error = error instanceof Error ? error.message : "平台同步失败";
        if (!session.corpId) this.onChange?.();
      }
    }
    return this.status();
  }

  private installModels(session: Session, models: ReturnType<typeof parseModels>, staffId?: string) {
    const scope = session.scope;
    const keyed = session.authMethod === "apiKey";
    const { apiOrigin, corpId } = session;
    for (const model of models) {
      // Preserve the original Lark IDs used by saved tasks, Bots and visibility settings.
      const key = keyed ? [apiOrigin, session.accountRef, model.modelId] : [apiOrigin, corpId, staffId, model.modelId];
      const logicalModelId = (keyed ? "platform-" : "evose-") +
        createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 24);
      this.pool.logicalModels.set(logicalModelId, {
        id: logicalModelId,
        displayName: model.name.slice(0, 128),
        builtIn: true,
        capabilities: model.capabilities,
        contextWindow: model.contextWindow,
        fallbackIds: []
      });
      this.pool.endpoints.push({
        endpointId: "ep-" + logicalModelId,
        logicalModelId,
        providerType: keyed ? "openai-compatible" : "anthropic",
        apiKey: "",
        baseUrl: keyed ? apiOrigin : apiOrigin + "/sdk/v1",
        actualModelName: model.modelId,
        platformAccountId: session.id,
        platformName: session.platformName,
        platformModelName: model.name,
        enabled: true,
        weight: 10,
        circuitOpenUntil: 0,
        consecutiveFailures: 0,
        platformFetch: (_url, init) => this.messages(session.id, scope, init)
      });
    }
  }

  private async messages(accountId: string, scope: AbortController, init?: RequestInit) {
    this.checkOwner();
    const session = this.sessions.get(accountId);
    if (!session || scope !== session.scope || (session.authMethod === "lark" && !session.corpId)) {
      throw new Error("平台连接已更改，请重新选择模型");
    }
    const keyed = session.authMethod === "apiKey";
    const headers = keyed
      ? { "Content-Type": "application/json", Authorization: "Bearer " + session.token }
      : requestHeaders(session.token, session.corpId);
    const path = keyed ? "/chat/completions" : "/sdk/v1/messages";
    const response = await platformFetch(session.apiOrigin + path, {
      method: "POST",
      headers,
      body: init?.body,
      redirect: "error",
      signal: init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal
    });
    if (keyed) {
      if (response.ok) return response;
      const status = response.status;
      const message = status === 401 ? new PlatformExpired(true).message : "模型平台拒绝请求（HTTP " + status + "）";
      if (status === 401 && scope === session.scope) await this.logout(message, session.owner, accountId);
      await response.body?.cancel().catch(() => undefined);
      return Response.json({ error: { type: "api_error", message } }, { status });
    }
    // Platform auth middleware can return a business error in a successful HTTP envelope,
    // even for stream requests. Never pass such an envelope to the SSE parser.
    let status = response.status;
    if (response.headers.get("content-type")?.includes("application/json")) {
      const json = await response.clone().json().catch(() => null) as { code?: number } | null;
      if (status !== 401 && json?.code) status = json.code === 1010 ? 402 : json.code === 1011 ? 403 : json.code;
    }
    if (status === 401 || status === 402 || status === 403) {
      const message = status === 401
        ? new PlatformExpired().message
        : status === 402
          ? "当前成员额度已用尽，请查看模型管理"
          : "当前企业成员无权使用这个模型";
      if (status === 401 && scope === session.scope) await this.logout(message, session.owner, accountId);
      await response.body?.cancel().catch(() => undefined);
      return Response.json({ type: "error", error: { type: "api_error", message } }, { status });
    }
    if (status !== response.status) throw new Error("模型平台拒绝了模型请求，请检查模型配置与账号权限");
    return response;
  }
}
