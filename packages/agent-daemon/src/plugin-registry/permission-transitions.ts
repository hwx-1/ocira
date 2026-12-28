import { isLexicalPathWithinRoot, PluginPermissionGrantSchema,
  type PluginRecordView, type PluginPermissionGrant, type PluginPermissionRequest } from "@myagent/protocol-sdk/plugin-kernel";
import type { AuditInput } from "./store.js";

const limits = ["commands", "hosts", "paths", "envKeys"] as const;

export function requireReviewedVersion(record: Pick<PluginRecordView, "fingerprint">, fingerprint: unknown) {
  if (!fingerprint || fingerprint !== record.fingerprint) throw new Error("插件已更新或缺少已复核的指纹，请重新核对权限");
}

function everyDeclared(requested: string[] | undefined, declared: string[] | undefined, matches: (value: string, allowed: string) => boolean): boolean {
  if (!requested?.length) return true;
  if (!declared?.length) return false;
  return requested.every((value) => declared.some((allowed) => matches(value, allowed)));
}

/** 授权范围只能收窄，不能借 setPermissions 增加清单之外的路径/主机/命令/变量。 */
export function assertGrantWithinDeclaration(grant: PluginPermissionRequest, declaration: PluginPermissionRequest): void {
  if (!everyDeclared(grant.paths, declaration.paths, (candidate, root) => isLexicalPathWithinRoot(root, candidate))) {
    throw new Error(`${grant.permission} 授权路径超出清单声明`);
  }
  if (!everyDeclared(grant.hosts, declaration.hosts, (candidate, allowed) => candidate === allowed)) {
    throw new Error(`${grant.permission} 授权主机超出清单声明`);
  }
  if (!everyDeclared(grant.commands, declaration.commands, (candidate, allowed) => candidate === allowed)) {
    throw new Error(`${grant.permission} 授权命令超出清单声明`);
  }
  if (!everyDeclared(grant.envKeys, declaration.envKeys, (candidate, allowed) => candidate === allowed && candidate !== "*")) {
    throw new Error(`${grant.permission} 环境变量超出清单声明，且禁止 *`);
  }
}

type Grant = PluginPermissionGrant;
type Subject = Pick<PluginRecordView, "id" | "projectPath" | "fingerprint" | "permissions">;
type Cause = "review" | "version-changed" | "project-revoked" | "uninstalled";

function equalGrant(previous: Grant, next: Grant) {
  return previous.decision === next.decision && previous.scope === next.scope
    && previous.manifestFingerprint === next.manifestFingerprint
    && limits.every(key => previous[key]?.length === next[key]?.length
      && !next[key]?.some(v => !previous[key]?.includes(v)));
}

/** Accept only declared scopes. Omitted target lists are not equivalent to
 * explicit lists: a missing path list may fall back to the whole declaration. */
export function reviewedGrants(record: PluginRecordView, raw: unknown, now: number) {
  const requested = PluginPermissionGrantSchema.array().parse(raw);
  const names = new Set(requested.map(p => p.permission));
  if (names.size !== requested.length) throw new Error("不能重复提交同一权限");
  const declarations = new Map(record.manifest.permissions.map(p => [p.permission, p]));
  const next = requested.map(grant => {
    const declared = declarations.get(grant.permission);
    if (!declared) throw new Error(`不能授予清单未声明的权限: ${grant.permission}`);
    if (grant.manifestFingerprint !== undefined) requireReviewedVersion(record, grant.manifestFingerprint);
    assertGrantWithinDeclaration(grant, declared);
    const previous = record.permissions.find(p => p.permission === grant.permission);
    const stamped: Grant = { ...grant, grantedAt: now, manifestFingerprint: record.fingerprint };
    for (const key of limits) {
      if (stamped[key]) stamped[key] = [...new Set(stamped[key])].sort();
    }
    if (previous && equalGrant(previous, stamped)) return previous;
    if (grant.decision === "allow") {
      if (!record.trusted) throw new Error("项目来源尚未受信任，无法授予权限");
      for (const key of limits) {
        if (declared[key]?.length && !grant[key]?.length) throw new Error(`${grant.permission} 缺少精确的授权范围`);
      }
    }
    return stamped;
  });
  // Only an explicit new decision can reverse a refusal, never an omitted row.
  return next.concat(record.permissions.filter(p => p.decision === "deny"
    && p.manifestFingerprint === record.fingerprint && !names.has(p.permission)));
}

/** No raw declarations, paths, commands, arguments or environment keys in the audit. */
export function grantTransition(subject: Subject, next: Grant[], cause: Cause) {
  const before = new Map(subject.permissions.map(p => [p.permission, p]));
  const after = new Map(next.map(p => [p.permission, p]));
  const entries: AuditInput[] = [];
  let extendsAccess = false;
  for (const permission of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(permission);
    const grant = after.get(permission);
    if (old && grant && equalGrant(old, grant)) continue;
    if (grant?.decision === "allow" && (old?.decision !== "allow" || old.manifestFingerprint !== subject.fingerprint
      || old.scope !== grant.scope || limits.some(key => grant[key]?.some(v => !old[key]?.includes(v))))) extendsAccess = true;
    const decision = grant?.decision;
    const verb = decision === "allow" ? "授予" : decision === "ask" ? "改为询问" : decision === "deny" ? "拒绝" : "清除";
    entries.push({
      pluginId: subject.id, projectPath: subject.projectPath, action: "permission_changed", permission,
      decision: decision === "allow" ? "allowed" : decision === "ask" ? "recorded" : "denied",
      summary: `${verb} ${permission}${grant ? " · " + grant.scope : ""}`,
      metadata: { cause, fingerprint: subject.fingerprint, before: old?.decision ?? null, after: decision ?? null,
        previousScope: old?.scope ?? null, scope: grant?.scope ?? null,
        targetsChanged: limits.filter(key => old?.[key]?.length !== grant?.[key]?.length
          || grant?.[key]?.some(value => !old?.[key]?.includes(value))) }
    });
  }
  return { entries, extendsAccess };
}
