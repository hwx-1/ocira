import { assertInstallDestination, assertOriginReceipt, legacyGithubKey } from "./managed-origin.js";
import { requireReviewedVersion } from "./permission-transitions.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isLexicalPathWithinRoot, qualifyPluginId, validatePermissionRequests, PluginPackageOriginSchema, type PluginPackageOrigin, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonDb } from "../db/sqlite.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import type { PluginScanner } from "../plugin-scanner/scanner.js";
import { deploymentFingerprint } from "./activation.js";
import { buildRecord } from "../plugin-scanner/records.js";
import { directoryIntegrity, managedPluginKey, managedPluginsRoot, safePluginInstallDir } from "./install.js";

interface Package {
  origin?: PluginPackageOrigin;
  directory: string;
  manifestPath?: string;
  packageName: string;
  version: string;
  managed: boolean;
  integrity: string;
  mcpEntry?: string;
  mcpArgs?: string[];
  dependencyCount?: number;
}
interface Journal {
  id: string;
  key: string;
  before: boolean;
  operation: "install" | "remove";
  transaction: string;
}

function begin(home: string) {
  const parent = path.dirname(managedPluginsRoot(home));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(parent, ".deployment-"));
}

function cleanup(stage: string) {
  // Never discard an uncommitted backup on rollback failure.
  if (!fs.existsSync(path.join(stage, "pending.json"))) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* stale staging data only */ }
  }
}

function targetFor(home: string, key: string) {
  if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(key)) throw new Error("无效的受管目录标识");
  const target = safePluginInstallDir(home, key);
  for (const dir of new Set([managedPluginsRoot(home), path.dirname(target), target])) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("受管插件目录不能是符号链接");
  }
  return target;
}

// All moves stay on the destination volume. SQLite commits the deployment ID
// along with the registry and audit row. Recovery uses that ID as the decision.
function settle(home: string, stage: string, journal: Journal, committed: boolean) {
  const target = targetFor(home, journal.key);
  const backup = path.join(stage, "previous");
  if (!committed && (fs.existsSync(backup) || !journal.before)) {
    if (fs.existsSync(target)) fs.renameSync(target, path.join(stage, "rejected"));
    if (journal.before) fs.renameSync(backup, target);
  }
  fs.unlinkSync(path.join(stage, "pending.json"));
}

export function recoverDeployments(home: string) {
  const parent = path.dirname(managedPluginsRoot(home));
  if (!fs.existsSync(parent)) return;
  for (const file of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!file.isDirectory() || !/^\.deployment-[\w-]+$/.test(file.name)) continue;
    const stage = path.join(parent, file.name);
    const pending = path.join(stage, "pending.json");
    if (!fs.existsSync(pending)) continue;
    const journal = JSON.parse(fs.readFileSync(pending, "utf8")) as Journal;
    const current = daemonDb.pluginRegistry.get(journal.id);
    const committed = journal.operation === "remove" ? !current
      : current?.manifest.metadata.deploymentId === journal.transaction;
    settle(home, stage, journal, committed);
    cleanup(stage);
  }
}

async function publish(home: string, stage: string, ids: Set<string>, journal: Journal | undefined,
  staged: string | undefined, commit: () => PluginRecordView | undefined) {
  const target = journal && targetFor(home, journal.key);
  if (target && journal) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (journal.before && !managedPluginKey(home, { root: target, kind: "explicit-path", sourceKey: target })) {
      throw new Error("目标目录未受插件中心管理，拒绝覆盖");
    }
    const draft = path.join(stage, "intent");
    fs.writeFileSync(draft, JSON.stringify(journal), { mode: 0o600, flag: "wx" });
    fs.renameSync(draft, path.join(stage, "pending.json"));
  }
  let result: PluginRecordView | undefined;
  try {
    for (const id of ids) await pluginRuntime.retire(id);
    if (target && journal?.before) fs.renameSync(target, path.join(stage, "previous"));
    if (target && staged) fs.renameSync(staged, target);
    result = daemonDb.transaction(commit);
  } catch (error) {
    if (journal) settle(home, stage, journal, false);
    await pluginRuntime.reconcile(undefined, ids);
    throw error;
  }
  if (journal) settle(home, stage, journal, true);
  return result;
}

/** Acquisition may run concurrently. Only a validated, single-package result
 * reaches the serialized directory/registry/child transition. */
export async function deployPlugin<T extends Package>(home: string, scanner: PluginScanner, sourceType: string,
  acquire: (stagingHome: string) => Promise<T>) {
  const stage = begin(home);
  let phase = "acquire";
  try {
    const pkg = await acquire(stage);
    phase = "validate";
    if (!pkg.manifestPath) throw new Error("安装包缺少插件清单");
    const origin = pkg.managed ? PluginPackageOriginSchema.parse(pkg.origin) : undefined;
    if (origin && (origin.kind !== sourceType || origin.packageName !== pkg.packageName || origin.integrity !== pkg.integrity)) {
      throw new Error("插件来源与下载结果不一致");
    }
    if (origin) assertOriginReceipt(pkg.directory, origin);
    const content = directoryIntegrity(pkg.directory);
    // Only a host-verified bin from the managed npm installer can select a package mount.
    // A package's own plugin.json, hooks, command, cwd and env have no authority in this mode.
    const scan = sourceType === "npm" && pkg.managed && pkg.mcpEntry ? {
      canceled: false, diagnostics: [], plugins: [buildRecord({
        logicalId: pkg.packageName, name: pkg.packageName, version: pkg.version, now: Date.now(),
        kinds: ["mcp-server"], provides: ["tools"], runtime: "mcp-stdio", entry: pkg.mcpEntry,
        source: { kind: "explicit-path", root: pkg.directory, manifestPath: pkg.manifestPath, sourceKey: pkg.directory },
        fingerprintMaterial: content, metadata: { command: "node", args: [pkg.mcpEntry, ...(pkg.mcpArgs ?? [])], managedNodeMcp: true,
          dependencyCount: pkg.dependencyCount },
        manifestExtra: { permissions: [{ permission: "process.spawn", commands: ["node"],
          reason: "使用内置 Node.js 在系统沙箱内启动 " + [pkg.mcpEntry, ...(pkg.mcpArgs ?? [])].join(" ") }] }
      }).record]
    } : await scanner.scan({ explicitOnly: true, explicitPaths: [pkg.manifestPath] });
    const [record] = scan.plugins;
    if (scan.canceled || scan.plugins.length !== 1 || !record || scan.diagnostics.some(d => d.severity === "error")) {
      throw new Error("插件清单校验失败，未安装。" + (scan.diagnostics[0]?.message ?? "需要且只能有一个有效插件"));
    }
    const issues = validatePermissionRequests(record.manifest.permissions);
    if (issues.length) throw new Error(issues.join("。"));
    if (record.compatibility.status === "incompatible") throw new Error(record.compatibility.reason ?? "插件不兼容");
    if (record.runtime === "node-child" || record.kinds.some(k => k === "dsh-plugin" || k === "model-provider")) {
      const entry = record.manifest.entry;
      const file = entry && path.resolve(pkg.directory, entry);
      if (!entry || path.isAbsolute(entry) || !file || !isLexicalPathWithinRoot(pkg.directory, file) ||
        !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("插件缺少有效的包内相对入口文件");
    }
    const stagedKey = pkg.managed ? path.relative(managedPluginsRoot(stage), pkg.directory).split(path.sep).join("/") : undefined;
    const realHome = fs.realpathSync(home);
    const managedRoot = managedPluginsRoot(realHome);
    const key = origin?.kind === "github" && stagedKey && !fs.existsSync(targetFor(realHome, stagedKey))
      ? legacyGithubKey(managedRoot, origin) ?? stagedKey : stagedKey;
    const directory = key ? targetFor(realHome, key) : fs.realpathSync(pkg.directory);
    if (!key && isLexicalPathWithinRoot(managedRoot, directory)) {
      throw new Error("受管安装目录不能作为本地插件再次导入");
    }
    const manifestPath = path.join(directory, path.basename(pkg.manifestPath));
    const transaction = randomUUID();
    if (path.basename(manifestPath) === "SKILL.md") {
      if (record.runtime !== "declarative" || !record.kinds.includes("skill") || !record.manifest.metadata.valid) {
        throw new Error("独立 SKILL.md 必须是有效的声明式技能");
      }
      // A staged path becomes invalid immediately after directory publication.
      record.manifest.metadata.skillFile = manifestPath;
    }
    record.source = { ...record.source, root: directory, sourceKey: directory, manifestPath,
      ...(origin && { origin, packageName: origin.packageName }) };
    record.id = qualifyPluginId(record.source, record.manifestId);
    record.fingerprint = deploymentFingerprint(directory, content, pkg.mcpEntry, pkg.mcpArgs, origin);
    record.installedAt = Date.now();
    Object.assign(record.manifest.metadata, {
      packageDirectory: directory, manifestPath, managed: pkg.managed, contentDigest: content, deploymentId: transaction, sourceType
    });
    const diagnostics = scan.diagnostics.map(d => ({ ...d, path: d.path?.replace(pkg.directory, directory) }));
    record.diagnostics = diagnostics;
    phase = "publish";
    return await pluginRuntime.exclusive(async () => {
      if (directoryIntegrity(pkg.directory) !== content) throw new Error("安装期间插件内容已变化，请重新确认");
      const store = daemonDb.pluginRegistry;
      const originalPath = key ? targetFor(home, key) : pkg.directory;
      const known = store.list();
      const previous = known.filter(r => r.source.kind === "explicit-path" &&
        (r.source.root === directory || r.source.root === originalPath));
      if (known.some(r => r.id === record.id && !previous.includes(r))) {
        throw new Error("插件标识与其他来源冲突，已保留原登记");
      }
      if (origin) {
        assertOriginReceipt(pkg.directory, origin);
        assertInstallDestination(directory, origin, previous);
      }
      const existing = previous.find(r => r.id === record.id && r.fingerprint === record.fingerprint);
      if (existing && (!key || (fs.existsSync(directory) && directoryIntegrity(directory) === content))) {
        if (origin) assertOriginReceipt(directory, origin);
        return { ...pkg, directory, manifestPath, scanned: [pluginRuntime.decorate(existing)], diagnostics };
      }
      const ids = new Set(previous.map(r => r.id));
      const journal: Journal | undefined = key ? { id: record.id, transaction, key, before: fs.existsSync(directory), operation: "install" } : undefined;
      const installed = await publish(home, stage, ids, journal, pkg.managed ? pkg.directory : undefined, () => {
        for (const id of ids) if (id !== record.id) store.remove(id);
        store.upsertScanned([record]);
        if (existing?.enabled) store.setEnabled(record.id, false);
        const revision = origin?.kind === "github" ? origin.ref : origin?.version ?? record.version;
        store.audit({ pluginId: record.id, action: ids.size ? "upgraded" : "installed", decision: "allowed",
          summary: `安装 ${record.name}@${revision}，未执行安装脚本`,
          metadata: { integrity: pkg.integrity, directory, sourceType, transaction, origin } });
        return store.get(record.id)!;
      });
      return { ...pkg, directory, manifestPath, scanned: [installed!], diagnostics };
    });
  } catch (error) {
    try {
      daemonDb.pluginRegistry.audit({ action: "runtime_error", decision: "denied", summary: "插件安装失败",
        metadata: { phase, sourceType } });
    } catch { /* Preserve the original acquisition or publication error. */ }
    throw error;
  } finally { cleanup(stage); }
}

export function removeDeployment(home: string, id: string, deleteFiles: boolean, expectedFingerprint?: unknown) {
  return pluginRuntime.exclusive(async () => {
    const record = daemonDb.pluginRegistry.get(id);
    if (!record || record.source.sourceKey.startsWith("legacy-plugin:")) throw new Error("插件未登记或由旧版专家包管理");
    if (deleteFiles || expectedFingerprint !== undefined) requireReviewedVersion(record, expectedFingerprint);
    const key = deleteFiles && record.manifest.metadata.managed !== false ? managedPluginKey(home, record.source) : undefined;
    const stage = begin(home);
    try {
      await publish(home, stage, new Set([id]), key
        ? { id, transaction: randomUUID(), key, before: true, operation: "remove" } : undefined, undefined, () => {
        daemonDb.pluginRegistry.remove(id);
        return undefined;
      });
      return { removed: true, filesDeleted: !!key };
    } finally { cleanup(stage); }
  });
}
