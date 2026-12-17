import { unpackPluginZip } from "./plugin-archive.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isLexicalPathWithinRoot, qualifyPluginId, type PluginSourceRef } from "@myagent/protocol-sdk/plugin-kernel";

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
  directory: string;
  manifestPath: string;
  packageName: string;
  version: string;
  integrity: string;
  managed: boolean;
}

function readPackageIdentity(directory: string): { manifestPath: string; packageName: string; version: string } {
  for (const file of ["plugin.json", "package.json", "dsh-plugin.json"]) {
    const manifestPath = path.join(directory, file);
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const packageName = String(raw.id ?? raw.name ?? "").trim();
      const version = String(raw.version ?? "0.0.0").trim();
      if (packageName) return { manifestPath, packageName, version };
    } catch {
      // 交给扫描器生成结构化清单错误；这里只负责定位入口。
    }
  }
  throw new Error("导入目录缺少可识别的 plugin.json/package.json/dsh-plugin.json");
}

function directoryIntegrity(directory: string): string {
  const hash = createHash("sha256");
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`导入包不允许符号链接: ${entry.name}`);
      hash.update(`${path.relative(directory, full).replaceAll("\\", "/")}\0`);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  walk(directory);
  return `sha256-${hash.digest("base64")}`;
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
  const source = path.resolve(options.sourcePath);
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
  let preservePrevious = false;
  try {
    // 先解压到临时目录读取身份，再移动到受管目录；目标名不含用户可控路径分隔符。
    const extracted = extractPluginZip(source, path.join(tmp, "payload"));
    try {
      const identity = readPackageIdentity(extracted.root);
      const logicalName = identity.packageName.replace(/^@/, "").replaceAll("/", "__");
      const target = safePluginInstallDir(options.myagentHome, logicalName);
      const manifestPath = path.join(target, path.relative(extracted.root, identity.manifestPath));
      const integrity = directoryIntegrity(extracted.root);
      fs.writeFileSync(path.join(extracted.root, ".myagent-install.json"), JSON.stringify({
        packageName: identity.packageName,
        version: identity.version,
        installedAt: Date.now(),
        integrity,
        source,
        sourceType: "zip",
        scriptsExecuted: false
      }, null, 2), { mode: 0o600 });

      const previous = path.join(tmp, "previous");
      const updating = fs.existsSync(target);
      if (updating) fs.renameSync(target, previous);
      try {
        fs.renameSync(extracted.root, target);
      } catch (error) {
        if (updating) {
          try { fs.renameSync(previous, target); }
          catch (restoreError) {
            preservePrevious = true;
            throw new AggregateError([error, restoreError], "插件更新失败，旧版本保留在 " + previous);
          }
        }
        throw error;
      }
      return { directory: target, manifestPath, packageName: identity.packageName, version: identity.version, integrity, managed: true };
    } finally {
      extracted.cleanup();
    }
  } finally {
    if (!preservePrevious) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 卸载时只有来源确实位于受管目录才允许删文件；folder 导入绝不删除原目录。 */
export function ownsManagedPluginDirectory(myagentHome: string, source: PluginSourceRef): boolean {
  const root = path.resolve(managedPluginsRoot(myagentHome));
  const candidates = [source.root, source.manifestPath ? path.dirname(source.manifestPath) : undefined]
    .filter((value): value is string => Boolean(value))
    .map((value) => path.resolve(value));
  return candidates.some((candidate) => candidate !== root && isLexicalPathWithinRoot(root, candidate));
}

/** 只删除由本模块计算出的受管目录；来源为用户文件夹时拒绝物理删除。 */
export function removeManagedPluginDir(myagentHome: string, pluginId: string): boolean {
  const target = safePluginInstallDir(myagentHome, pluginId);
  const root = path.resolve(managedPluginsRoot(myagentHome));
  if (!isLexicalPathWithinRoot(root, target) || target === root) throw new Error("拒绝删除非受管插件目录");
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}
