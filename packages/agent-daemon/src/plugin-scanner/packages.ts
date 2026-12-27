import path from "node:path";
import { isRecord, stringArray, stringValue } from "./frontmatter.js";
import { readJson, listDirectory, isDirectoryEntry, isFileEntry } from "./readers.js";
import { buildRecord, toolCapabilities, type CapabilityIdentity } from "./records.js";
import { analyzeDshCompatibility } from "../dsh/compat.js";
import { IGNORED_SCAN_DIRECTORIES, ScanAbortedError } from "./safe-io.js";
import type { DirectoryLocation, ArtifactContext } from "./context.js";
import type { PluginCapability, PluginKind, PluginPermissionRequest, PluginRuntime } from "@myagent/protocol-sdk/plugin-kernel";

interface PackageMetadata {
  id: string;
  name: string;
  version?: string;
  description?: string;
  kinds: PluginKind[];
  provides: PluginCapability[];
  runtime: PluginRuntime;
  entry?: string;
  inject: string[];
  permissions: PluginPermissionRequest[];
  apiVersion?: string;
  platforms?: ("darwin" | "linux" | "win32")[];
  panel?: unknown;
  homepage?: string;
  inferred: boolean;
  declared: Record<string, unknown>;
  dsh: boolean;
}

function parseDeclaredPackage(value: Record<string, unknown>, dsh: boolean): PackageMetadata | undefined {
  const baseId = stringValue(value.id) ?? stringValue(value.name);
  if (!baseId) return undefined;
  const declaredKinds = stringArray(value.kinds) as PluginKind[];
  const manifest = isRecord(value.plugin) ? value.plugin : undefined;
  const dshMeta = isRecord(value.dsh) ? value.dsh : undefined;
  const inject = [...new Set([
    ...stringArray(value.inject),
    ...stringArray(dshMeta?.inject),
    ...stringArray(manifest?.inject)
  ])];
  const rawProvides = stringArray(value.provides);
  const provides = rawProvides.length
    ? rawProvides as PluginCapability[]
    : inferProvides(inject, value, dsh);
  const kinds = declaredKinds.length
    ? declaredKinds
    : inferKinds(value, provides, dsh);
  const runtime = (stringValue(value.runtime) as PluginRuntime | undefined)
    ?? (dsh ? "dsh-child" : "node-child");
  const entry = stringValue(value.entry)
    ?? stringValue(value.main)
    ?? stringValue(dshMeta?.entry);
  const permissions = Array.isArray(value.permissions)
    ? value.permissions.filter(isRecord) as unknown as PluginPermissionRequest[]
    : [];
  const platforms = stringArray(value.platforms).filter(
    (item): item is "darwin" | "linux" | "win32" => item === "darwin" || item === "linux" || item === "win32"
  );
  const panel = isRecord(value.panel) ? value.panel : undefined;
  return {
    id: baseId,
    name: stringValue(value.displayName) ?? stringValue(value.name) ?? baseId,
    version: stringValue(value.version),
    description: stringValue(value.description),
    kinds,
    provides,
    runtime,
    ...(entry ? { entry } : {}),
    inject,
    permissions,
    ...(stringValue(value.apiVersion) ? { apiVersion: stringValue(value.apiVersion) } : {}),
    ...(platforms.length ? { platforms } : {}),
    ...(panel ? { panel } : {}),
    ...(stringValue(value.homepage) ? { homepage: stringValue(value.homepage) } : {}),
    inferred: !stringValue(value.schemaVersion),
    declared: value,
    dsh
  };
}

function inferProvides(inject: string[], value: Record<string, unknown>, dsh: boolean): PluginCapability[] {
  const services = new Set([...inject.map((item) => item.toLowerCase()), ...stringArray(value.provides).map((item) => item.toLowerCase())]);
  const provides = new Set<PluginCapability>();
  for (const service of services) {
    if (/(^|[.:/_-])tools?($|[.:/_-])/.test(service)) provides.add("tools");
    if (/(^|[.:/_-])skills?($|[.:/_-])/.test(service)) provides.add("skills");
    if (/(^|[.:/_-])(llm|models?|provider)($|[.:/_-])/.test(service)) provides.add("models");
    if (/(^|[.:/_-])config($|[.:/_-])/.test(service)) provides.add("sessions");
    if (/(^|[.:/_-])(events?|effects?|lifecycles?)($|[.:/_-])/.test(service)) provides.add("agent-loop");
    if (/(^|[.:/_-])(ui|panels?|slots?)($|[.:/_-])/.test(service)) provides.add("ui");
  }
  if (dsh && provides.size === 0) provides.add("agent-loop");
  return [...provides];
}

function inferKinds(value: Record<string, unknown>, provides: PluginCapability[], dsh: boolean): PluginKind[] {
  if (dsh || stringArray(value.inject).length || isRecord(value.dsh)) return ["dsh-plugin"];
  const kinds = new Set<PluginKind>();
  if (provides.includes("tools")) kinds.add("tool");
  if (provides.includes("models")) kinds.add("model-provider");
  if (provides.includes("ui")) kinds.add("ui-panel");
  if (provides.includes("skills")) kinds.add("skill");
  if (kinds.size === 0) kinds.add("kernel-extension");
  return [...kinds];
}

function safeScripts(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, true]));
}

function packageCapabilities(meta: PackageMetadata): CapabilityIdentity[] {
  const capabilities: CapabilityIdentity[] = [];
  if (meta.provides.includes("tools")) capabilities.push(toolCapabilities(meta.id)[0]);
  if (meta.provides.includes("ui") || meta.panel) capabilities.push({ kind: "panel", name: meta.id });
  if (meta.provides.includes("models")) capabilities.push({ kind: "model", name: meta.id });
  return capabilities;
}

export async function scanPackageRoot(
  ctx: ArtifactContext,
  location: DirectoryLocation,
  packageDirectory: string,
  options: { npmGlobal?: boolean; dsh?: boolean; explicitManifestFile?: string } = {}
): Promise<void> {
  const pluginJsonPath = path.join(packageDirectory, "plugin.json");
  const packageJsonPath = path.join(packageDirectory, "package.json");
  const dshJsonPath = path.join(packageDirectory, "dsh-plugin.json");

  let primaryPath = options.explicitManifestFile ?? pluginJsonPath;
  let json = await readJson(ctx, location.root, primaryPath, { optional: true });
  let raw: unknown;
  let rawText = "";
  let size = 0;
  let isDsh = Boolean(options.dsh) || primaryPath === dshJsonPath;

  if (options.explicitManifestFile) {
    if (json && isRecord(json.value)) {
      raw = json.value;
      rawText = json.raw;
      size = json.size;
      isDsh = isDsh || isRecord(json.value.dsh) || stringArray(json.value.inject).length > 0;
    }
  } else if (json && isRecord(json.value)) {
    raw = json.value;
    rawText = json.raw;
    size = json.size;
  } else {
    primaryPath = packageJsonPath;
    json = await readJson(ctx, location.root, packageJsonPath, { optional: true });
    if (json && isRecord(json.value)) {
      raw = json.value;
      rawText = json.raw;
      size = json.size;
      isDsh = isDsh || isRecord(json.value.dsh) || stringArray(json.value.inject).length > 0;
    } else {
      primaryPath = dshJsonPath;
      json = await readJson(ctx, location.root, dshJsonPath, { optional: true });
      if (json && isRecord(json.value)) {
        raw = json.value;
        rawText = json.raw;
        size = json.size;
        isDsh = true;
      }
    }
  }
  if (!isRecord(raw)) return;

  // package.json 与 plugin.json 同时存在时，也读取另一份元数据用于依赖/DSH/inject 识别。
  if (primaryPath !== packageJsonPath && !options.explicitManifestFile) {
    const packageJson = await readJson(ctx, location.root, packageJsonPath, { optional: true });
    if (packageJson && isRecord(packageJson.value)) {
      raw = { ...packageJson.value, ...raw };
      rawText = `${packageJson.raw}\n${rawText}`;
      size += packageJson.size;
      isDsh = isDsh || isRecord(packageJson.value.dsh);
    }
  }
  if (!isRecord(raw)) return;

  const plainPackage = primaryPath === packageJsonPath && !isDsh && !isRecord(raw.plugin)
    && !stringArray(raw.kinds).length && !stringArray(raw.provides).length && !isRecord(raw.dsh)
    && !stringArray(raw.inject).length && !raw.runtime;
  const declaration = isRecord(raw.plugin) ? { ...raw, ...raw.plugin } : raw;
  const meta = parseDeclaredPackage(declaration, isDsh);
  if (!meta) return;
  const scripts = safeScripts(raw.scripts);
  for (const lifecycle of ["preinstall", "install", "postinstall", "prepare"]) {
    if (scripts[lifecycle]) {
      ctx.diagnostics.report({
        code: "INSTALL_SCRIPT_NOT_RUN",
        path: primaryPath,
        severity: "info",
        message: `包声明了 ${lifecycle} 脚本；只读扫描未执行它。`,
        hint: "安装时默认禁用生命周期脚本；如确需运行，应在独立安装流程中单独确认。"
      });
    }
  }

  const now = ctx.now();
  const sourceKey = packageDirectory;
  const manifestExtra: Record<string, unknown> = {};
  if (meta.apiVersion) manifestExtra.apiVersion = meta.apiVersion;
  if (meta.platforms) manifestExtra.platforms = meta.platforms;
  if (meta.panel) manifestExtra.panel = meta.panel;
  if (meta.homepage) manifestExtra.homepage = meta.homepage;

  try {
    // The registry is visible to the desktop and diagnostics. Only persist a public endpoint.
    const optionsRaw = declaration.providerOptions;
    let providerOptions: { baseUrl: string } | undefined;
    if (meta.kinds.includes("model-provider") && isRecord(optionsRaw) && optionsRaw.baseUrl !== undefined) {
      const url = new URL(String(optionsRaw.baseUrl));
      if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password ||
        !meta.permissions.some(p => p.permission === "network" && p.hosts?.includes(url.host))) {
        throw new Error("Provider 必须声明 HTTPS 公开端点和对应的精确网络权限");
      }
      providerOptions = { baseUrl: url.href };
    }
    const compatibility = meta.dsh || meta.kinds.includes("dsh-plugin")
      ? analyzeDshCompatibility({
          name: meta.name,
          version: meta.version,
          inject: meta.inject,
          dependencies: isRecord(raw.dependencies) ? raw.dependencies as Record<string, string> : {},
          cordis: isRecord(raw.cordis) ? raw.cordis as { inject?: string[]; services?: string[] } : undefined,
          myagent: isRecord(raw.myagent) ? raw.myagent as { apis?: string[] } : undefined
        })
      : undefined;
    const found = buildRecord({
      logicalId: meta.id,
      name: meta.name,
      version: meta.version,
      description: meta.description,
      kinds: meta.kinds,
      provides: meta.provides,
      runtime: meta.runtime,
      ...(meta.entry ? { entry: meta.entry } : {}),
      inject: meta.inject,
      source: {
        kind: location.kind,
        // 包入口相对 package.json 所在目录解析；扫描根可能是包含多个包的目录。
        root: packageDirectory,
        manifestPath: primaryPath,
        ...(location.projectPath ? { projectPath: location.projectPath } : {}),
        ...(location.packageName ? { packageName: location.packageName } : {}),
        sourceKey
      },
      fingerprintMaterial: { type: "package-metadata", packageDirectory, size, raw: rawText },
      now,
      inferred: meta.inferred,
      compatibility: plainPackage ? {
        status: "incompatible", supportedServices: [], missingServices: [], unsupportedApis: [],
        reason: "普通 npm 包缺少 Ocira 插件声明。MCP 服务请通过 Bot 的 MCP 配置接入。"
      } : compatibility,
      metadata: {
        packageDirectory,
        manifestPath: primaryPath,
        ...(options.npmGlobal ? { npmGlobal: true } : {}),
        ...(options.dsh ? { dshDirectory: true } : {}),
        lifecycleScriptsPresent: scripts,
        entryExecuted: false,
        ...(providerOptions ? { providerOptions } : {}),
        dependencies: isRecord(raw.dependencies) ? Object.keys(raw.dependencies).sort() : [],
        ...(isRecord(raw.dsh) ? {
          dsh: {
            inject: stringArray(raw.dsh.inject),
            ...(stringValue(raw.dsh.entry) ? { entry: stringValue(raw.dsh.entry) } : {})
          }
        } : {})
      },
      manifestExtra: {
        ...manifestExtra,
        permissions: meta.permissions
      },
      capabilities: packageCapabilities(meta)
    });
    ctx.emit(found, `package:${packageDirectory}`);
  } catch (error) {
    ctx.diagnostics.report({
      code: "INVALID_PLUGIN_MANIFEST",
      path: primaryPath,
      message: `插件清单字段无效: ${error instanceof Error ? error.message.split("\n").slice(0, 2).join(" ") : String(error)}`,
      hint: "检查 id/name/version/kinds/runtime、权限和入口字段；不会执行该包。"
    });
  }
}

/** npm 全局 node_modules：只枚举直接包与 @scope 下一层，不递归依赖。 */
export async function scanNpmNodeModules(ctx: ArtifactContext, location: DirectoryLocation): Promise<void> {
  const entries = await listDirectory(ctx, location.root, location.directory);
  for (const entry of entries) {
    if (!isDirectoryEntry(entry)) continue;
    if (entry.name.startsWith("@")) {
      const scopedDir = path.join(location.directory, entry.name);
      const scoped = await listDirectory(ctx, location.root, scopedDir);
      for (const child of scoped) {
        if (!isDirectoryEntry(child)) continue;
        const packageDirectory = path.join(scopedDir, child.name);
        await scanPackageRoot(ctx, {
          ...location,
          packageName: `${entry.name}/${child.name}`
        }, packageDirectory, { npmGlobal: location.kind === "npm-global" });
      }
    } else {
      await scanPackageRoot(ctx, { ...location, packageName: entry.name }, path.join(location.directory, entry.name), {
        npmGlobal: location.kind === "npm-global"
      });
    }
  }
}

export async function scanDshDirectory(ctx: ArtifactContext, location: DirectoryLocation): Promise<void> {
  const entries = await listDirectory(ctx, location.root, location.directory);
  let directManifest = false;
  for (const entry of entries.filter(isFileEntry)) {
    if (entry.name === "plugin.json" || entry.name === "package.json" || entry.name === "dsh-plugin.json") {
      directManifest = true;
      break;
    }
  }
  if (directManifest) await scanPackageRoot(ctx, location, location.directory, { dsh: true });
  for (const entry of entries) {
    if (!isDirectoryEntry(entry) || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    await scanPackageRoot(ctx, location, path.join(location.directory, entry.name), { dsh: true });
  }
}

export async function scanPackageTree(ctx: ArtifactContext, location: DirectoryLocation): Promise<void> {
  // 显式目录本身是包时只分析包根；否则仅向下查找有限深度的清单，避免递归 node_modules。
  await scanPackageRoot(ctx, location, location.directory);
  const entries = await listDirectory(ctx, location.root, location.directory);
  for (const entry of entries) {
    if (!isDirectoryEntry(entry) || entry.name.startsWith(".") || IGNORED_SCAN_DIRECTORIES.has(entry.name)) continue;
    if (["skills", "experts", ".agents", ".claude"].includes(entry.name)) continue;
    try {
      await ctx.io.tick(ctx.yieldEvery);
      await scanPackageRoot(ctx, location, path.join(location.directory, entry.name));
    } catch (error) {
      if (error instanceof ScanAbortedError) throw error;
    }
  }
}
