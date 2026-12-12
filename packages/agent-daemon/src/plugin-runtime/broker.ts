import fs from "node:fs";
import path from "node:path";
import {
  isLexicalPathWithinRoot,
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
  projectRoots?: string[];
}

export interface ApprovalRequest {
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

const SENSITIVE_KEYS = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|private[-_]?key|cloud-session)/i;
const SECRET_VALUE = /\b(Bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,}|[A-Fa-f0-9]{64})\b/g;

export function redactPluginText(input: string): string {
  return input
    .replace(SECRET_VALUE, "[REDACTED]")
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]");
}

export function redactPluginMetadata(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MaxDepth]";
  if (typeof value === "string") return redactPluginText(value).slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactPluginMetadata(item, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      result[key] = SENSITIVE_KEYS.test(key) ? "[REDACTED]" : redactPluginMetadata(child, depth + 1);
    }
    return result;
  }
  return value;
}

function expandsRoot(value: string, ctx: CapabilityContext): string {
  if (value === "${plugin}" || value.startsWith("${plugin}/")) {
    return path.join("${plugin}", value.slice("${plugin}".length));
  }
  if (value === "${workspace}" || value.startsWith("${workspace}/")) {
    const root = ctx.projectRoots?.[0];
    if (!root) throw new Error("清单使用 ${workspace}，但当前插件没有项目根");
    return path.join(root, value.slice("${workspace}".length));
  }
  return value;
}

function realpathOrSelf(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export class CapabilityBroker {
  private sessionGrants = new Map<string, Set<PluginPermission>>();

  constructor(
    private readonly approve?: ApprovalHandler,
    private readonly audit?: BrokerAuditSink
  ) {}

  public async request(ctx: CapabilityContext, req: CapabilityRequest): Promise<unknown> {
    const permission = METHOD_PERMISSIONS[req.method];
    if (!permission) {
      this.recordDenied(ctx, req.method, undefined, "未知或未声明的能力方法");
      throw new Error(`UNAUTHORIZED: 未开放的能力方法 ${req.method}`);
    }
    const declaration = ctx.manifest.permissions.find((p) => p.permission === permission);
    if (!declaration) {
      this.recordDenied(ctx, req.method, permission, "清单未声明该权限");
      throw new Error(`UNAUTHORIZED: 插件未声明 ${permission}`);
    }
    const allowed = await this.authorize(ctx, declaration, req);
    if (!allowed) throw new Error(`UNAUTHORIZED: 用户拒绝或权限策略禁止 ${permission}`);

    switch (req.method) {
      case "fs.readFile": {
        const file = this.resolveFile(ctx, declaration, String(req.params?.path ?? ""), false);
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 512 * 1024) throw new Error("文件不存在、不是普通文件或超过 512KB");
        return { path: file, content: fs.readFileSync(file, "utf8") };
      }
      case "fs.writeFile": {
        const file = this.resolveFile(ctx, declaration, String(req.params?.path ?? ""), true);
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
          if (!keys.includes(key) || key === "*") {
            this.recordDenied(ctx, req.method, permission, `环境变量不在白名单: ${key}`);
            throw new Error(`UNAUTHORIZED: 不允许读取环境变量 ${key}`);
          }
          if (process.env[key] !== undefined) result[key] = process.env[key]!;
        }
        return result;
      }
      case "audit.write":
        this.audit?.({
          pluginId: ctx.pluginId,
          decision: "recorded",
          summary: redactPluginText(String(req.params?.summary ?? "插件写入审计")).slice(0, 2000),
          metadata: redactPluginMetadata(req.params?.metadata) as Record<string, unknown>
        });
        return { recorded: true };
      case "model.invoke":
      case "session.read":
      case "session.write":
      case "memory.read":
      case "memory.write":
      case "task.read":
      case "task.write":
      case "worktree.write":
      case "remote.invoke":
      case "notification.send":
      case "computer.use":
        // 这些能力必须由 Daemon 在 Task 7/9/12 注入具体处理器；
        // 通过授权不代表自动获得实现，避免返回空对象造成“假成功”。
        throw new Error(`UNAVAILABLE: 能力处理器尚未接入 ${req.method}`);
      default:
        throw new Error(`UNAUTHORIZED: 未知能力 ${req.method}`);
    }
  }

  private async authorize(ctx: CapabilityContext, declaration: PluginPermissionRequest, req: CapabilityRequest): Promise<boolean> {
    const grant = ctx.grants.find((g) => g.permission === declaration.permission);
    if (grant?.decision === "deny") {
      this.recordDenied(ctx, req.method, declaration.permission, "用户已拒绝");
      return false;
    }
    if (grant?.decision === "allow") {
      if (grant.scope === "session" && this.sessionGrants.get(ctx.pluginId)?.has(declaration.permission)) return true;
      if ((grant.scope === "plugin-version" || grant.scope === "permanent") && this.scopeMatches(grant, ctx)) return true;
      // once 不命中持久授权：每次调用仍需 approval handler 现场批准。
    }
    if (!this.approve) {
      this.recordDenied(ctx, req.method, declaration.permission, "没有可用审批处理器，默认拒绝");
      return false;
    }
    const approved = await this.approve({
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
    if (!approved) return false;
    if (grant?.scope === "session") {
      const set = this.sessionGrants.get(ctx.pluginId) ?? new Set<PluginPermission>();
      set.add(declaration.permission);
      this.sessionGrants.set(ctx.pluginId, set);
    }
    return true;
  }

  private scopeMatches(grant: PluginPermissionGrant, ctx: CapabilityContext): boolean {
    const fingerprint = (ctx.manifest as PluginManifest & { fingerprint?: string }).fingerprint;
    if (grant.scope === "plugin-version") return grant.manifestFingerprint === fingerprint;
    return true;
  }

  private resolveFile(ctx: CapabilityContext, declaration: PluginPermissionRequest, requested: string, writing: boolean): string {
    if (!requested || requested.includes("\0")) throw new Error("非法文件路径");
    const roots = (declaration.paths ?? []).map((root) => path.resolve(expandsRoot(root, ctx)));
    if (roots.length === 0) throw new Error("文件权限没有授权目录");
    const candidate = path.resolve(path.isAbsolute(requested) ? requested : path.join(roots[0], requested));
    if (!roots.some((root) => isLexicalPathWithinRoot(root, candidate))) {
      throw new Error("PATH_ESCAPE: 路径不在声明的授权根内");
    }
    const real = realpathOrSelf(candidate);
    // 对已存在文件检查 realpath；写入新文件时检查最近的已存在父目录，防 symlink 逃逸。
    let existingAncestor = real;
    while (!fs.existsSync(existingAncestor)) {
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) break;
      existingAncestor = parent;
    }
    const ancestorReal = realpathOrSelf(existingAncestor);
    const inside = roots.some((root) => {
      const realRoot = realpathOrSelf(root);
      return isLexicalPathWithinRoot(realRoot, ancestorReal) && isLexicalPathWithinRoot(realRoot, real);
    });
    if (!inside) throw new Error("PATH_ESCAPE: realpath 超出授权根（可能为符号链接）");
    if (!writing && !fs.existsSync(real)) throw new Error("文件不存在");
    return real;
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

/** 构造插件子进程环境：只继承白名单，任何密钥都必须逐项声明。 */
export function buildPluginEnv(declaredKeys: string[] = [], base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: base.PATH ?? "/usr/bin:/bin",
    HOME: base.HOME ?? osHome(),
    TMPDIR: base.TMPDIR ?? "/tmp",
    LANG: base.LANG ?? "en_US.UTF-8",
    NODE_ENV: "production"
  };
  for (const key of declaredKeys) {
    if (key === "*" || SENSITIVE_KEYS.test(key)) continue;
    if (base[key] !== undefined) env[key] = base[key]!;
  }
  return env;
}

function osHome(): string {
  // 延迟 require 会破坏 Bun 打包静态分析；这里仅在 HOME 缺失时使用 os。
  return process.env.USERPROFILE ?? "/tmp";
}
