import { platformFetch } from "./platform-network.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PlatformChoice, PlatformProfile, PlatformStatus } from "@myagent/protocol-sdk";
import { PlatformExpired, httpsOrigin, parseModels, quotaSchema, requestHeaders, sdk, platformName, compatibleBase, listKeyModels } from "./platform-api.js";
import { parsePlatformProfile, PlatformSessionStore, type SavedPlatformSession } from "./platform-store.js";
import type { ModelPoolState } from "./state.js";

interface Pending extends PlatformProfile {
  state: string;
  authAppId: string;
  expires: number;
  owner: string;
}

interface Session extends SavedPlatformSession {
  owner: string;
  organizations: PlatformChoice[];
  preferredCorp?: string;
  member?: string;
  quota?: PlatformStatus["quota"];
}

const id = z.union([z.string().min(1), z.number().int().safe().transform(String)]);
const channels = z.array(z.object({ provider: z.string(), auth_app_id: id, display_name: z.string() }));
const organizations = z.array(z.object({ id, name: z.string() }));
const member = z.object({ id, name: z.string().nullish() });
const profile = z.object({ user: member.omit({ id: true }), staff: member });

function publicProfile({ platformName, authMethod, apiOrigin, webOrigin }: PlatformProfile): PlatformProfile {
  return { platformName, authMethod, apiOrigin, webOrigin };
}

/** The engine owns the credential. The renderer only receives public status and the live catalog. */
export class PlatformConnection {
  private pending?: Pending;
  private session?: Session;
  private generation = 0;
  private scope = new AbortController();
  private defaults?: PlatformProfile;
  private error?: string;
  onChange?: () => void;

  private activeOwner?: string;
  private restored?: Promise<void>;
  private storageWarning?: string;
  private requiresLogin = false;

  constructor(private pool: ModelPoolState, private owner: () => string,
    private store: Pick<PlatformSessionStore, "read" | "save" | "remove" | "readProfile" | "writeProfile"> = new PlatformSessionStore()) {}

  private async persist(session: Session) {
    const { owner, token, corpId, accountRef } = session;
    try {
      if (!owner) throw new Error();
      await this.store.save(owner, { ...publicProfile(session), token, corpId, accountRef });
      if (this.session !== session) return;
      this.store.writeProfile(owner, publicProfile(session));
      if (this.session === session) this.storageWarning = undefined;
    } catch {
      if (this.session === session) this.storageWarning = "未能保存平台登录，请检查系统凭据存储。当前会话仍可使用。";
    }
  }

  /** Share the initial read across startup and simultaneous desktop status requests. */
  restore() {
    this.checkOwner();
    const owner = this.activeOwner;
    if (!owner || this.session || this.pending) return this.restored ?? Promise.resolve();
    return this.restored ??= this.load(owner, ++this.generation);
  }

  private async load(owner: string, revision: number) {
    try { this.defaults = this.store.readProfile(owner); }
    catch { this.error = "平台配置无法读取，请重新配置。"; }
    let saved: SavedPlatformSession | undefined;
    try {
      saved = await this.store.read(owner);
    } catch {
      if (revision === this.generation && owner === this.owner()) {
        this.storageWarning = "无法读取已保存的平台登录。请允许 Ocira 访问系统凭据后重试，或移除旧配置再重新连接。";
      }
      return;
    }
    if (!saved || revision !== this.generation || owner !== this.owner()) return;
    const { corpId, ...credentials } = saved;
    this.defaults = publicProfile(saved);
    this.session = { ...credentials, owner, organizations: [], preferredCorp: corpId };
    this.storageWarning = undefined;
    await this.refresh();
  }

  private clearModels(resetScope = true) {
    for (const ep of this.pool.endpoints) {
      if (ep.platformFetch) this.pool.logicalModels.delete(ep.logicalModelId);
    }
    this.pool.endpoints = this.pool.endpoints.filter(ep => !ep.platformFetch);
    if (resetScope) {
      this.pool.summaries.clear();
      this.scope.abort();
      this.scope = new AbortController();
    }
  }

  async logout(error?: string, owner = this.activeOwner ?? this.owner()) {
    const revision = ++this.generation;
    this.pending = undefined;
    this.session = undefined;
    this.restored = Promise.resolve();
    this.error = error;
    this.requiresLogin = !!error;
    this.storageWarning = undefined;
    this.clearModels();
    const removal = owner && this.store.remove(owner);
    this.onChange?.();
    try { await removal; }
    catch {
      if (revision === this.generation) this.storageWarning = "无法完全清除已保存的登录，请检查系统凭据存储。";
    }
  }

  checkOwner() {
    const owner = this.owner();
    if (this.activeOwner === owner) return;
    const previous = this.activeOwner;
    this.activeOwner = owner;
    if (previous !== undefined) {
      void this.logout(undefined, previous);
      this.defaults = undefined;
    }
    this.restored = undefined;
  }

  status(): PlatformStatus {
    this.checkOwner();
    const flags = { error: this.error, requiresLogin: this.requiresLogin, storageWarning: this.storageWarning };
    if (!this.session) return {
      ...(this.defaults ?? { apiOrigin: "", webOrigin: "", authMethod: "lark" as const, platformName: "" }), linked: false, organizations: [], ...flags
    };
    const { organizations, corpId, member, quota } = this.session;
    return { linked: true, ...publicProfile(this.session), organizations, corpId, member, quota, ...flags };
  }

  configure(input: Record<string, unknown>) {
    this.checkOwner();
    if (this.session) throw new Error("更改连接方式或站点前，请先退出当前平台账号");
    const profile = parsePlatformProfile(input);
    if (!this.activeOwner) throw new Error("请先登录 Ocira");
    try { this.store.writeProfile(this.activeOwner, profile); }
    catch { throw new Error("未能保存平台配置，请检查本机数据目录"); }
    ++this.generation;
    this.pending = undefined;
    this.defaults = profile;
    this.error = undefined;
    this.requiresLogin = false;
    this.onChange?.();
    return this.status();
  }

  async forget() {
    this.checkOwner();
    const owner = this.activeOwner;
    if (owner) {
      try { this.store.writeProfile(owner); }
      catch { throw new Error("未能移除平台配置，请检查本机数据目录"); }
    }
    this.defaults = undefined;
    await this.logout();
    return this.status();
  }

  async rename(raw: unknown) {
    this.checkOwner();
    const session = this.session;
    if (!session) throw new Error("请先连接平台");
    const name = platformName(raw);
    for (const ep of this.pool.endpoints) {
      if (!ep.platformFetch) continue;
      const model = this.pool.logicalModels.get(ep.logicalModelId);
      if (model) model.displayName = (name + " · " + (ep.platformModelName ?? ep.actualModelName)).slice(0, 128);
    }
    session.platformName = name;
    this.defaults = publicProfile(session);
    await this.persist(session);
    if (session === this.session) this.onChange?.();
    return this.status();
  }

  async connectKey(input: Record<string, unknown>) {
    this.checkOwner();
    const name = platformName(input.platformName);
    const apiOrigin = compatibleBase(input.apiOrigin);
    const token = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!token || /[^!-~]/.test(token)) throw new Error("请填写有效的 API Key");
    const owner = this.owner();
    const revision = ++this.generation;
    this.pending = undefined;
    // A failed replacement must leave the current account and its credential untouched.
    const models = await listKeyModels(apiOrigin, token);
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消连接");
    const session: Session = {
      platformName: name, authMethod: "apiKey", apiOrigin, webOrigin: "",
      owner, token, accountRef: randomUUID(), organizations: []
    };
    this.clearModels();
    this.session = session;
    this.defaults = publicProfile(session);
    this.requiresLogin = false;
    this.error = undefined;
    this.installModels(session, models);
    await this.persist(session);
    if (revision === this.generation) this.onChange?.();
    return this.status();
  }

  async begin(input: Record<string, unknown>) {
    this.checkOwner();
    const apiOrigin = httpsOrigin(input.apiOrigin);
    const webOrigin = httpsOrigin(input.webOrigin);
    const name = platformName(input.platformName);
    const owner = this.owner();
    const revision = ++this.generation;
    this.pending = undefined;
    const apps = (await sdk(apiOrigin, "auth-apps/login/enabled", channels))
      .filter(app => app.provider === "lark");
    if (!apps.length) throw new Error("该平台尚未启用 Lark 登录");
    const app = input.channelId ? apps.find(item => item.auth_app_id === input.channelId) : apps.length === 1 ? apps[0] : undefined;
    if (!app) return { channels: apps.map(item => ({ id: item.auth_app_id, name: item.display_name })) };
    const state = randomUUID();
    const redirectUri = webOrigin + "/login";
    const params = new URLSearchParams({ state, redirect_uri: redirectUri });
    const path = "auth-apps/login/" + encodeURIComponent(app.auth_app_id) + "/authorize-url?" + params;
    const { authorize_url } = await sdk(apiOrigin, path, z.object({ authorize_url: z.string().url() }));
    const url = new URL(authorize_url);
    if (url.origin !== "https://accounts.larksuite.com" || url.username || url.password ||
        url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state ||
        url.searchParams.getAll("redirect_uri").length !== 1 || url.searchParams.get("redirect_uri") !== redirectUri) {
      throw new Error("平台返回的 Lark 授权地址不匹配");
    }
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消登录");
    this.pending = { platformName: name, authMethod: "lark", apiOrigin, webOrigin, owner, state, authAppId: app.auth_app_id, expires: Date.now() + 300_000 };
    return { authorizeUrl: authorize_url, redirectUri };
  }

  async complete(raw: unknown) {
    this.checkOwner();
    const pending = this.pending;
    this.pending = undefined;
    const revision = ++this.generation;
    if (!pending || Date.now() >= pending.expires) throw new Error("Lark 授权已过期，请重新登录");
    const { state, authAppId, webOrigin, apiOrigin, owner } = pending;
    let url: URL;
    try { url = new URL(String(raw)); } catch { throw new Error("Lark 回调地址无效"); }
    const query = url.searchParams;
    if (url.origin !== webOrigin || url.pathname !== "/login" || url.username || url.password || url.hash ||
        query.getAll("state").length !== 1 || query.get("state") !== state) throw new Error("Lark 授权校验失败，请重试");
    if (query.has("error") || query.getAll("code").length !== 1 || !query.get("code")) throw new Error("Lark 未授予登录权限");
    const { access_token: token } = await sdk(apiOrigin, "auth-apps/login", z.object({ access_token: z.string().min(1) }), {
      body: { auth_app_id: authAppId, state, code: query.get("code"), redirect_uri: webOrigin + "/login" }
    });
    if (revision !== this.generation || owner !== this.owner()) throw new Error("已取消登录");
    this.clearModels();
    this.defaults = publicProfile(pending);
    const session = this.session = { ...this.defaults, owner, token, organizations: [] };
    this.requiresLogin = false;
    this.error = undefined;
    // Save as soon as the code is exchanged. A transient catalog failure must not cost another scan.
    await this.persist(session);
    this.checkOwner();
    if (this.session !== session || revision !== this.generation) return this.status();
    return this.refresh();
  }

  async refresh(requested?: string): Promise<PlatformStatus> {
    this.checkOwner();
    const session = this.session;
    if (!session) {
      if (this.storageWarning) {
        this.restored = undefined;
        await this.restore();
      }
      return this.status();
    }
    if (requested && !session.organizations.some(corp => corp.id === requested)) throw new Error("请选择当前账号所属的企业");
    const revision = ++this.generation;
    const { apiOrigin, token } = session;
    try {
      if (session.authMethod === "apiKey") {
        const models = await listKeyModels(apiOrigin, token);
        this.checkOwner();
        if (revision !== this.generation || this.session !== session) return this.status();
        this.clearModels(false);
        this.installModels(session, models);
        this.error = undefined;
        if (this.storageWarning) await this.persist(session);
        if (revision === this.generation) this.onChange?.();
        return this.status();
      }
      if (!session.organizations.length) {
        const corps = await sdk(apiOrigin, "corps/mine/list", organizations, { token });
        this.checkOwner();
        if (revision !== this.generation || this.session !== session) return this.status();
        session.organizations = corps;
        this.error = corps.length ? undefined : "该账号没有可用的企业，请确认使用了正确的 Lark 账号";
      }
      const corps = session.organizations;
      const corpId = requested ?? session.corpId ?? session.preferredCorp ?? (corps.length === 1 ? corps[0].id : undefined);
      if (!corpId || !corps.some(corp => corp.id === corpId)) {
        if (corpId) this.error = "上次使用的企业已不可用，请重新选择计费企业";
        this.onChange?.();
        return this.status();
      }
      const opts = { token, corpId };
      const [identity, rows, quota] = await Promise.all([
        sdk(apiOrigin, "users/mine/info", profile, opts),
        sdk(apiOrigin, "models", z.array(z.unknown()), opts),
        sdk(apiOrigin, "quota/mine/usage", quotaSchema, opts).catch(error => {
          if (error instanceof PlatformExpired) throw error;
          return undefined; // Older private deployments may not expose the quota view.
        })
      ]);
      this.checkOwner();
      if (revision !== this.generation || this.session !== session) return this.status();
      const models = parseModels(rows);
      const persistChoice = corpId !== session.preferredCorp || !!this.storageWarning;
      this.clearModels(session.corpId !== corpId);
      session.preferredCorp = corpId;
      Object.assign(session, { corpId, member: identity.staff.name || identity.user.name, quota });
      this.error = models.length ? undefined : "该企业没有可用的对话模型，请检查平台权限";
      this.installModels(session, models, identity.staff.id);
      if (persistChoice) await this.persist(session);
      if (revision === this.generation) this.onChange?.();
    } catch (error) {
      this.checkOwner();
      if (revision !== this.generation) return this.status();
      if (error instanceof PlatformExpired) await this.logout(error.message);
      else {
        this.error = error instanceof Error ? error.message : "平台同步失败";
        if (!session.corpId) this.onChange?.();
      }
    }
    return this.status();
  }

  private installModels(session: Session, models: ReturnType<typeof parseModels>, staffId?: string) {
    const scope = this.scope;
    const keyed = session.authMethod === "apiKey";
    const { apiOrigin, corpId } = session;
    for (const model of models) {
      // Preserve the original Lark IDs used by saved tasks, Bots and visibility settings.
      const key = keyed ? [apiOrigin, session.accountRef, model.modelId] : [apiOrigin, corpId, staffId, model.modelId];
      const logicalModelId = (keyed ? "platform-" : "evose-") +
        createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 24);
      this.pool.logicalModels.set(logicalModelId, {
        id: logicalModelId, displayName: (session.platformName + " · " + model.name).slice(0, 128), builtIn: true,
        capabilities: model.capabilities, contextWindow: model.contextWindow, fallbackIds: []
      });
      this.pool.endpoints.push({
        endpointId: "ep-" + logicalModelId, logicalModelId, providerType: keyed ? "openai-compatible" : "anthropic",
        apiKey: "", baseUrl: keyed ? apiOrigin : apiOrigin + "/sdk/v1",
        actualModelName: model.modelId, platformModelName: model.name, enabled: true,
        weight: 10, circuitOpenUntil: 0, consecutiveFailures: 0,
        platformFetch: (_url, init) => this.messages(scope, init)
      });
    }
  }

  private async messages(scope: AbortController, init?: RequestInit) {
    this.checkOwner();
    const session = this.session;
    if (!session || scope !== this.scope || (session.authMethod === "lark" && !session.corpId)) {
      throw new Error("平台连接已更改，请重新选择模型");
    }
    const keyed = session.authMethod === "apiKey";
    const headers = keyed
      ? { "Content-Type": "application/json", Authorization: "Bearer " + session.token }
      : requestHeaders(session.token, session.corpId);
    const path = keyed ? "/chat/completions" : "/sdk/v1/messages";
    const response = await platformFetch(session.apiOrigin + path, {
      method: "POST", headers, body: init?.body, redirect: "error",
      signal: init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal
    });
    if (keyed) {
      if (response.ok) return response;
      const status = response.status;
      const message = status === 401 ? new PlatformExpired(true).message : "模型平台拒绝请求（HTTP " + status + "）";
      if (status === 401 && scope === this.scope) await this.logout(message);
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
      const message = status === 401 ? new PlatformExpired().message :
        status === 402 ? "当前成员额度已用尽，请查看模型管理" : "当前企业成员无权使用这个模型";
      if (status === 401 && scope === this.scope) await this.logout(message);
      await response.body?.cancel().catch(() => undefined);
      return Response.json({ type: "error", error: { type: "api_error", message } }, { status });
    }
    if (status !== response.status) throw new Error("模型平台拒绝了模型请求，请检查模型配置与账号权限");
    return response;
  }
}
