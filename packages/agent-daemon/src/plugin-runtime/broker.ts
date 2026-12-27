import type { HostCapabilities, Invocation } from "./host-capabilities.js";
import { SENSITIVE_KEYS, redactPluginText, redactPluginMetadata } from "../tools/metadata.js";
import fs from "node:fs";
import path from "node:path";
import { resolvePluginFile } from "./file-policy.js";
import {
  type PluginManifest,
  type PluginPermission,
  type PluginPermissionGrant,
  type PluginPermissionRequest
} from "@myagent/protocol-sdk/plugin-kernel";

export interface CapabilityRequest {
  method: "fs.readFile" | "fs.writeFile" | "env.read" | "model.invoke" | "session.read" | "memory.read" | "task.read" | "audit.write" | string;
  params?: Record<string, unknown>;
}

export interface CapabilityContext {
  pluginId: string;
  manifest: PluginManifest;
  grants: PluginPermissionGrant[];
  fingerprint?: string;
  pluginRoot?: string;
  current?: () => boolean;
  projectRoots?: string[];
  host?: HostCapabilities;
  invocation?: Invocation;
}

export interface ApprovalRequest {
  taskId?: string;
  signal?: AbortSignal;
  pluginId: string;
  permission: PluginPermission;
  summary: string;
  params?: Record<string, unknown>;
}

export type ApprovalHandler = (request: ApprovalRequest) => Promise<boolean>;

export interface BrokerAuditEntry {
  pluginId: string;
  permission?: PluginPermission;
  decision: "allowed" | "denied" | "approved" | "rejected" | "recorded";
  summary: string;
  metadata?: Record<string, unknown>;
}

export type BrokerAuditSink = (entry: BrokerAuditEntry) => void;

const METHOD_PERMISSIONS: Record<string, PluginPermission> = {
  "fs.readFile": "file.read",
  "fs.readdir": "file.read",
  "fs.stat": "file.read",
  "fs.writeFile": "file.write",
  "env.read": "env.read",
  "model.invoke": "model.invoke",
  "session.read": "session.read",
  "session.write": "session.write",
  "memory.read": "memory.read",
  "memory.write": "memory.write",
  "task.read": "task.read",
  "task.write": "task.write",
  "worktree.write": "worktree.write",
  "remote.invoke": "remote.invoke",
  "notification.send": "notification.send",
  "computer.use": "computer.use",
  "panel.rpc": "ui.panel"
};

const localMethods = new Set(["fs.readFile", "fs.stat", "fs.readdir", "fs.writeFile", "env.read"]);

export function availableCapabilities(manifest: PluginManifest, host?: HostCapabilities): string[] {
  return ["audit.write", ...Object.keys(METHOD_PERMISSIONS).filter(method =>
    (localMethods.has(method) || host?.supports(method)) &&
    manifest.permissions.some(p => p.permission === METHOD_PERMISSIONS[method]))];
}

export { redactPluginText, redactPluginMetadata };

export class CapabilityBroker {
  private sessionGrants = new Map<string, Set<string>>();

  constructor(
    private readonly approve?: ApprovalHandler,
    private readonly audit?: BrokerAuditSink
  ) {}

  public async request(ctx: CapabilityContext, req: CapabilityRequest): Promise<unknown> {
    if (req.method === "audit.write") {
      this.audit?.({
          pluginId: ctx.pluginId,
          decision: "recorded",
          summary: redactPluginText(String(req.params?.summary ?? "插件写入审计")).slice(0, 2000),
          metadata: redactPluginMetadata(req.params?.metadata) as Record<string, unknown>
        });
      return { recorded: true };
    }
    const permission = Object.hasOwn(METHOD_PERMISSIONS, req.method) && METHOD_PERMISSIONS[req.method];
    if (!permission) {
      this.recordDenied(ctx, req.method, undefined, "未知或未声明的能力方法");
      throw new Error(`UNAUTHORIZED: 未开放的能力方法 ${req.method}`);
    }
    const requested = ctx.manifest.permissions.find((p) => p.permission === permission);
    if (!requested) {
      this.recordDenied(ctx, req.method, permission, "清单未声明该权限");
      throw new Error(`UNAUTHORIZED: 插件未声明 ${permission}`);
    }
    const delegated = ctx.host?.supports(req.method);
    if (!localMethods.has(req.method) && !delegated) {
      this.recordDenied(ctx, req.method, permission, "能力处理器尚未接入");
      throw new Error(`UNAVAILABLE: 能力处理器尚未接入 ${req.method}`);
    }
    const grant = ctx.grants.find(g => g.permission === permission);
    // A stored grant can only narrow the manifest, even if imported from an older client.
    const limits = grant?.decision === "allow" ? grant : undefined;
    const declaration = {
      ...requested,
      paths: limits?.paths ?? requested.paths,
      envKeys: requested.envKeys?.filter(key => !limits?.envKeys || limits.envKeys.includes(key))
    };
    let action: (() => Promise<unknown>) | undefined;
    try {
      if (delegated) action = ctx.host!.prepare(ctx, req);
    } catch (error) {
      this.recordDenied(ctx, req.method, permission, "无效的任务上下文或参数");
      throw error;
    }
    const allowed = await this.authorize(ctx, declaration, req);
    if (ctx.current && !ctx.current()) throw new Error("插件或授权已发生变化");
    if (!allowed) throw new Error(`UNAUTHORIZED: 用户拒绝或权限策略禁止 ${permission}`);

    if (action) {
      try {
        const result = await action();
        this.audit?.({ pluginId: ctx.pluginId, permission, decision: "allowed", summary: req.method });
        return result;
      } catch (error) {
        this.recordDenied(ctx, req.method, permission, "任务能力调用未完成");
        throw error;
      }
    }

    switch (req.method) {
      case "fs.stat":
      case "fs.readdir": {
        const file = resolvePluginFile(ctx, declaration, String(req.params?.path ?? ""), false);
        if (req.method === "fs.readdir") return { entries: fs.readdirSync(file).slice(0, 2000) };
        const stat = fs.statSync(file);
        return { size: stat.size, directory: stat.isDirectory(), mtimeMs: stat.mtimeMs };
      }
      case "fs.readFile": {
        const file = resolvePluginFile(ctx, declaration, String(req.params?.path ?? ""), false);
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 512 * 1024) throw new Error("文件不存在、不是普通文件或超过 512KB");
        return { path: file, content: fs.readFileSync(file, "utf8") };
      }
      case "fs.writeFile": {
        const file = resolvePluginFile(ctx, declaration, String(req.params?.path ?? ""), true);
        const content = String(req.params?.content ?? "");
        if (Buffer.byteLength(content, "utf8") > 512 * 1024) throw new Error("单次写入超过 512KB");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
        return { path: file, written: Buffer.byteLength(content, "utf8") };
      }
      case "env.read": {
        const keys = declaration.envKeys ?? [];
        const requested = Array.isArray(req.params?.keys) ? req.params.keys.map(String) : keys;
        const result: Record<string, string> = {};
        for (const key of requested) {
          if (!keys.includes(key) || !safeHostKey(key)) {
            this.recordDenied(ctx, req.method, permission, `环境变量不在白名单: ${key}`);
            throw new Error(`UNAUTHORIZED: 不允许读取环境变量 ${key}`);
          }
          if (process.env[key] !== undefined) result[key] = process.env[key]!;
        }
        return result;
      }
      default:
        throw new Error(`UNAUTHORIZED: 未知能力 ${req.method}`);
    }
  }

  clear(pluginId: string) {
    this.sessionGrants.delete(pluginId);
  }

  private async authorize(ctx: CapabilityContext, declaration: PluginPermissionRequest, req: CapabilityRequest): Promise<boolean> {
    const grant = ctx.grants.find((g) => g.permission === declaration.permission);
    if (grant?.decision === "deny" || (grant?.manifestFingerprint && grant.manifestFingerprint !== ctx.fingerprint)) {
      this.recordDenied(ctx, req.method, declaration.permission, "用户已拒绝");
      return false;
    }
    const sessionKey = JSON.stringify([ctx.fingerprint, ctx.invocation?.taskId, declaration.permission, grant]);
    // A grant for model access is not consent to spend on arbitrary prompts.
    if (grant?.decision === "allow" && req.method !== "model.invoke") {
      if (grant.scope === "session" && ctx.invocation?.taskId && this.sessionGrants.get(ctx.pluginId)?.has(sessionKey)) return true;
      if ((grant.scope === "plugin-version" || grant.scope === "permanent") && this.scopeMatches(grant, ctx)) return true;
      // once 不命中持久授权：每次调用仍需 approval handler 现场批准。
    }
    if (!this.approve) {
      this.recordDenied(ctx, req.method, declaration.permission, "没有可用审批处理器，默认拒绝");
      return false;
    }
    const approved = await this.approve({
      taskId: ctx.invocation?.taskId,
      signal: ctx.invocation?.abortSignal,
      pluginId: ctx.pluginId,
      permission: declaration.permission,
      summary: `${req.method}: ${String(req.params?.path ?? req.params?.command ?? "")}`.slice(0, 1000),
      params: redactPluginMetadata(req.params) as Record<string, unknown>
    });
    this.audit?.({
      pluginId: ctx.pluginId,
      permission: declaration.permission,
      decision: approved ? "approved" : "rejected",
      summary: `${approved ? "批准" : "拒绝"} ${req.method}`
    });
    if (!approved || (ctx.current && !ctx.current())) return false;
    if (grant?.scope === "session" && ctx.invocation?.taskId) {
      const set = this.sessionGrants.get(ctx.pluginId) ?? new Set<string>();
      if (set.size >= 256) set.clear();
      set.add(sessionKey);
      this.sessionGrants.set(ctx.pluginId, set);
    }
    return true;
  }

  private scopeMatches(grant: PluginPermissionGrant, ctx: CapabilityContext): boolean {
    const fingerprint = ctx.fingerprint;
    if (grant.scope === "plugin-version") return Boolean(fingerprint) && grant.manifestFingerprint === fingerprint;
    return true;
  }

  private recordDenied(ctx: CapabilityContext, method: string, permission: PluginPermission | undefined, reason: string) {
    this.audit?.({
      pluginId: ctx.pluginId,
      permission,
      decision: "denied",
      summary: redactPluginText(`${method}: ${reason}`)
    });
  }
}

function safeHostKey(key: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !SENSITIVE_KEYS.test(key) &&
    !/(?:^|_)(?:TOKEN|PASSWD|CREDENTIALS?|AUTH|COOKIE|PROXY|KEY)(?:_|$)/i.test(key);
}

/** Filter explicitly exported values only. The isolation launcher supplies its own base environment. */
export function buildPluginEnv(declaredKeys: string[] = [], base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(declaredKeys.filter(key => safeHostKey(key) && base[key] !== undefined).map(key => [key, base[key]!]));
}
