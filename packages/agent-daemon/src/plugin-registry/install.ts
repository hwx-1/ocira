import { directoryIdentity } from "./package-identity.js";
import { unpackPluginZip } from "./plugin-archive.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLexicalPathWithinRoot, qualifyPluginId, type PluginPackageOrigin, type PluginSourceRef } from "@myagent/protocol-sdk/plugin-kernel";

/**
 * 新插件安装目录只由 Daemon 管理。旧专家包继续走 system/plugins.ts；
 * 本模块用于声明式包/后续 npm 安装，绝不递归删除用户导入的原始目录。
 */
export function managedPluginsRoot(myagentHome: string): string {
  return path.join(myagentHome, "plugins-v2", "packages");
}

export function safePluginInstallDir(myagentHome: string, pluginId: string): string {
  if (!/^[a-zA-Z0-9._@/-]{1,160}$/.test(pluginId) || pluginId.includes("..")) throw new Error("非法插件安装 ID");
  const root = path.resolve(managedPluginsRoot(myagentHome));
  const target = path.resolve(root, pluginId);
  if (target === root || !isLexicalPathWithinRoot(root, target)) throw new Error("插件安装路径越界");
  return target;
}

export interface ExtractedPlugin {
  root: string;
  cleanup: () => void;
}

/** Stage on the destination volume so a separate Windows TEMP drive is supported. */
export function extractPluginZip(zipPath: string, destination: string): ExtractedPlugin {
  if (fs.existsSync(destination)) throw new Error("插件解压位置已存在");
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const { root, cleanup } = unpackPluginZip(zipPath, parent);
  try {
    fs.renameSync(root, destination);
    return { root: destination, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export interface ImportedPluginPackage {
  origin?: Extract<PluginPackageOrigin, { kind: "zip" }>;
  directory: string;
  manifestPath: string;
  packageName: string;
  version: string;
  integrity: string;
  managed: boolean;
}

function readPackageIdentity(directory: string): { manifestPath: string; packageName: string; version: string } {
  const { manifest, packageName, version } = directoryIdentity(directory);
  return { manifestPath: path.join(directory, manifest), packageName, version };
}

export function directoryIntegrity(directory: string): string {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error("插件根目录必须是真实目录，不支持符号链接");
  const hash = createHash("sha256");
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (current === directory && entry.name === ".myagent-install.json" && entry.isFile()) continue;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`导入包不允许符号链接: ${entry.name}`);
      hash.update(`${path.relative(directory, full).replaceAll("\\", "/")}\0`);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) hash.update(createHash("sha256").update(fs.readFileSync(full)).digest());
      else throw new Error("插件包包含不支持的文件类型");
    }
  };
  walk(directory);
  return `sha256-${hash.digest("base64")}`;
}

/** 只发布同卷上已校验并写完元数据的目录。回滚失败时单独保留备份。 */
export function publishPluginDirectory(staged: string, target: string): void {
  if (!fs.existsSync(target)) return fs.renameSync(staged, target);
  const backup = fs.mkdtempSync(path.join(path.dirname(target), ".previous-"));
  const previous = path.join(backup, "package");
  let preservePrevious = false;
  try {
    fs.renameSync(target, previous);
    try {
      fs.renameSync(staged, target);
    } catch (error) {
      try { fs.renameSync(previous, target); }
      catch (restoreError) {
        preservePrevious = true;
        throw new AggregateError([error, restoreError], "插件更新失败，旧版本保留在 " + previous);
      }
      throw error;
    }
  } finally {
    if (!preservePrevious) fs.rmSync(backup, { recursive: true, force: true });
  }
}

function resolveLocalSourcePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("导入来源不能为空");
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      throw new Error(`无效的本地文件链接: ${trimmed}`);
    }
  }
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * 导入用户显式选择的本地包。zip 复制/解压到受管目录；folder 只读取原目录，
 * 不复制、不执行脚本，卸载时由调用方保证 managed=false 不删除源文件夹。
 */
export function importLocalPlugin(options: {
  myagentHome: string;
  sourcePath: string;
  sourceType: "folder" | "zip";
}): ImportedPluginPackage {
  const source = resolveLocalSourcePath(options.sourcePath);
  if (!fs.existsSync(source)) throw new Error(`导入来源不存在: ${source}`);
  if (options.sourceType === "folder") {
    if (!fs.statSync(source).isDirectory()) throw new Error("folder 导入需要目录");
    const identity = readPackageIdentity(source);
    return { directory: source, ...identity, integrity: directoryIntegrity(source), managed: false };
  }
  if (!fs.statSync(source).isFile()) throw new Error("zip 导入需要文件");
  const managed = managedPluginsRoot(options.myagentHome);
  fs.mkdirSync(managed, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(managed, ".import-"));
  try {
    // 先解压到临时目录读取身份，再移动到受管目录；目标名不含用户可控路径分隔符。
    const extracted = extractPluginZip(source, path.join(tmp, "payload"));
    try {
      const identity = readPackageIdentity(extracted.root);
      const logicalName = path.basename(identity.manifestPath) === "SKILL.md"
        ? "skill-" + createHash("sha256").update(identity.packageName).digest("hex").slice(0, 24)
        : identity.packageName.replace(/^@/, "").replaceAll("/", "__");
      const target = safePluginInstallDir(options.myagentHome, logicalName);
      const manifestPath = path.join(target, path.relative(extracted.root, identity.manifestPath));
      const integrity = directoryIntegrity(extracted.root);
      const origin = { kind: "zip" as const, packageName: identity.packageName, version: identity.version, integrity };
      fs.writeFileSync(path.join(extracted.root, ".myagent-install.json"), JSON.stringify({
        origin,
        packageName: identity.packageName,
        version: identity.version,
        installedAt: Date.now(),
        integrity,
        source,
        sourceType: "zip",
        scriptsExecuted: false
      }, null, 2), { mode: 0o600, flag: "wx" });

      publishPluginDirectory(extracted.root, target);
      return { origin, directory: target, manifestPath, packageName: identity.packageName, version: identity.version, integrity, managed: true };
    } finally {
      extracted.cleanup();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 扫描器登记真实路径。卸载按实际受管目录定位，清单名称可能属于另一个包。 */
export function managedPluginKey(myagentHome: string, source: PluginSourceRef): string | undefined {
  const directory = source.root || (source.manifestPath && path.dirname(source.manifestPath));
  const managed = managedPluginsRoot(myagentHome);
  if (!directory || !fs.existsSync(managed) || !fs.existsSync(directory)) return;
  const root = fs.realpathSync(managed);
  const base = isLexicalPathWithinRoot(root, directory) ? root : path.resolve(managed);
  if (!isLexicalPathWithinRoot(base, directory)) return;
  const key = path.relative(base, directory).split(path.sep).join("/");
  // GitHub / ZIP 为单层目录，npm 还支持 @scope/name。不删除包内的任意扫描子目录。
  if (!/^(?:@[^/]+\/)?[^/]+$/.test(key)) return;
  const target = path.resolve(root, key);
  if (fs.realpathSync(directory) !== target) return;
  if (!fs.lstatSync(path.join(target, ".myagent-install.json"), { throwIfNoEntry: false })?.isFile()) return;
  return key;
}

export function ownsManagedPluginDirectory(myagentHome: string, source: PluginSourceRef): boolean {
  return managedPluginKey(myagentHome, source) !== undefined;
}

/** 只删除由本模块计算出的受管目录；来源为用户文件夹时拒绝物理删除。 */
export function removeManagedPluginDir(myagentHome: string, pluginId: string): boolean {
  const target = safePluginInstallDir(myagentHome, pluginId);
  const root = path.resolve(managedPluginsRoot(myagentHome));
  if (!isLexicalPathWithinRoot(root, target) || target === root) throw new Error("拒绝删除非受管插件目录");
  if (!fs.existsSync(target)) return false;
  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(target);
  if (realTarget === realRoot || !isLexicalPathWithinRoot(realRoot, realTarget)) throw new Error("插件安装路径越界");
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}
