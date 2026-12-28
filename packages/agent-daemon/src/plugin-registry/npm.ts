import { parseNpmPackageSpec, reviewedStdioArgs, type PluginPackageOrigin } from "@myagent/protocol-sdk/plugin-kernel";
import { selectVersion } from "./npm-requirements.js";
import { pluginRuntimeVersion } from "../plugin-runtime/executor.js";
import { deadline, registryGet } from "./download.js";
import { createHash } from "node:crypto";
import { installNodeTree, metadataFor, registryOrigin, type NodePackage } from "./npm-tree.js";
import fs from "node:fs";
import path from "node:path";
import { safePluginInstallDir, publishPluginDirectory } from "./install.js";

export interface NpmSearchHit {
  name: string;
  version: string;
  description: string;
  publisher?: string;
  links?: { npm?: string; repository?: string };
  date?: string;
}

export interface NpmVersionMetadata {
  name: string;
  version: string;
  description?: string;
  dist: { tarball: string; integrity?: string; shasum?: string };
  dependencies?: Record<string, string>;
  bin?: NodePackage["bin"];
}

const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export function registryBase(registry?: string): string {
  return (registry || process.env.MYAGENT_NPM_REGISTRY || DEFAULT_REGISTRY).replace(/\/+$/, "");
}

function assertPublicRegistryAllowed(registry: string): void {
  registryOrigin(registry);
}

/** Free text is sent to a remote registry. Do not turn unsupported URLs,
 * shell fragments, JSON, env configuration or credentials into queries. */
export function registrySearchText(input: string) {
  const query = input.trim();
  if (!query) return "";
  const spec = parseNpmPackageSpec(query);
  if (spec && !spec.version) return spec.packageName;
  if (query.length > 200 || !/^[\p{L}\p{N}_.-]+(?: +[\p{L}\p{N}_.-]+)*$/u.test(query) ||
      /(?:^| +)(?:--?\S+|bearer|authorization|api[-_]?key|access[-_]?token|password)(?: +|$)/i.test(query)) {
    throw new Error("仅可搜索包名或简短关键词，请勿在搜索框中填写配置或凭据");
  }
  return query;
}

export async function searchNpmPlugins(query: string, options: { registry?: string; size?: number; signal?: AbortSignal } = {}): Promise<NpmSearchHit[]> {
  const q = registrySearchText(query);
  if (!q) return [];
  const base = registryBase(options.registry);
  assertPublicRegistryAllowed(base);
  const url = new URL("/-/v1/search", `${base}/`);
  url.searchParams.set("text", q);
  url.searchParams.set("size", String(Math.max(1, Math.min(50, options.size ?? 20))));
  const response = await registryGet(url.href, { accept: "application/json" }, deadline(12_000, options.signal));
  if (!response.ok) throw new Error(`npm 搜索失败: HTTP ${response.status}`);
  const body = await response.json() as { objects?: Array<{ package?: Record<string, unknown> }> };
  return (body.objects ?? []).map((entry) => {
    const p = entry.package ?? {};
    return {
      name: String(p.name ?? ""),
      version: String(p.version ?? ""),
      description: String(p.description ?? ""),
      publisher: (p.publisher as { username?: string } | undefined)?.username,
      links: p.links as NpmSearchHit["links"],
      date: typeof p.date === "string" ? p.date : undefined
    };
  }).filter((hit) => hit.name && hit.version);
}

export async function resolveNpmVersion(packageName: string, version = "latest", registry?: string, signal?: AbortSignal): Promise<NpmVersionMetadata> {
  const document = await metadataFor(packageName, { base: registryBase(registry), signal: deadline(20_000, signal) });
  return selectVersion(document, packageName, version);
}

export function verifyTarballIntegrity(buffer: Buffer, dist: NpmVersionMetadata["dist"]): void {
  if (dist.integrity) {
    const match = /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+={0,2})$/.exec(dist.integrity);
    if (!match) throw new Error("不支持的 integrity");
    const [, algorithm, expectedBase64] = match;
    const actual = createHash(algorithm).update(buffer).digest("base64");
    if (actual !== expectedBase64) throw new Error("npm 包 integrity 校验失败，已中止安装");
    return;
  }
  throw new Error("npm 包缺少强 integrity 摘要，拒绝安装");
}

export interface InstalledNpmPlugin {
  origin: Extract<PluginPackageOrigin, { kind: "npm" }>;
  packageName: string;
  version: string;
  directory: string;
  integrity: string;
  dependencies: Record<string, string>;
  /** npm 包解压后始终位于受管目录；manifest 供安装后只读扫描。 */
  managed: true;
  manifestPath?: string;
  mcpEntry?: string;
  mcpArgs?: string[];
  dependencyCount: number;
}

/**
 * 下载并解压 registry tarball 到受管目录。不会运行 npm install / postinstall；
 * 依赖以只读代码形式落盘，实际内容由部署层统一绑定到授权指纹。
 */
export async function installNpmPlugin(options: {
  myagentHome: string;
  packageName: string;
  version?: string;
  registry?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** 用户确认的精确 tarball integrity；与解析结果不一致时拒绝（防确认后版本被替换）。 */
  expectedIntegrity?: string;
  mcpBin?: string;
  expectedEntry?: string;
  mcpArgs?: string[];
}): Promise<InstalledNpmPlugin> {
  const signal = deadline(180_000, options.signal);
  const metadata = await resolveNpmVersion(options.packageName, options.version, options.registry, signal);
  const resolvedIntegrity = metadata.dist.integrity;
  if (!resolvedIntegrity || (options.expectedIntegrity && options.expectedIntegrity !== resolvedIntegrity)) {
    throw new Error("包版本或完整性摘要与用户确认不一致，请重新确认");
  }
  const mcpArgs = reviewedStdioArgs(options.mcpArgs ?? []);
  const previewEntry = nodeBins(metadata).find(b => b.name === options.mcpBin)?.entry;
  if (options.mcpBin ? !previewEntry || previewEntry !== options.expectedEntry : options.expectedEntry || mcpArgs.length) {
    throw new Error("MCP 入口与预览不一致，请重新确认");
  }
  const directory = safePluginInstallDir(options.myagentHome, metadata.name);
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(path.dirname(directory), ".npm-"));
  try {
    const packageRoot = path.join(tmp, "package");
    const { pkg, lock } = await installNodeTree(metadata, packageRoot,
      { base: registryBase(options.registry), signal, fetchImpl: options.fetchImpl,
        nodeVersion: options.mcpBin ? pluginRuntimeVersion() : undefined }, verifyTarballIntegrity);
    const mcpEntry = options.mcpBin ? verifiedBin(pkg, packageRoot, options.mcpBin) : undefined;
    if (mcpEntry && (!previewEntry || path.posix.normalize(mcpEntry) !== path.posix.normalize(previewEntry))) {
      throw new Error("MCP 入口与预览不一致，已中止安装");
    }
    const dependencyCount = Object.keys(lock).length - 1;
    const origin: InstalledNpmPlugin["origin"] = {
      kind: "npm", packageName: metadata.name, version: metadata.version, integrity: resolvedIntegrity,
      registry: new URL(registryBase(options.registry)).href.replace(/\/+$/, "")
    };
    const installRecord = {
      origin,
      packageName: metadata.name,
      version: metadata.version,
      installedAt: Date.now(),
      integrity: metadata.dist.integrity,
      source: metadata.dist.tarball,
      scriptsExecuted: false,
      ...(mcpEntry && { mcpBin: options.mcpBin, mcpEntry, mcpArgs }),
      lock,
      dependencies: pkg.dependencies ?? {}
    };
    fs.writeFileSync(path.join(packageRoot, ".myagent-install.json"), JSON.stringify(installRecord, null, 2), { mode: 0o600, flag: "wx" });
    publishPluginDirectory(packageRoot, directory);
    const manifestPath = ["plugin.json", "dsh-plugin.json", "package.json"]
      .map((file) => path.join(directory, file))
      .find((file) => fs.existsSync(file));
    return {
      origin,
      packageName: metadata.name,
      version: metadata.version,
      directory,
      integrity: installRecord.integrity!,
      dependencies: pkg.dependencies ?? {}, dependencyCount,
      ...(mcpEntry ? { mcpEntry, mcpArgs } : {}),
      managed: true,
      ...(manifestPath ? { manifestPath } : {})
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function nodeBins(pkg: Pick<NodePackage, "name" | "bin">) {
  const bin = pkg.bin;
  if (!bin) return [];
  const entries = typeof bin === "string" ? [[pkg.name.split("/").at(-1)!, bin]] : Object.entries(bin);
  return entries.filter(([key, value]) => /^[\w.-]+$/.test(key) && typeof value === "string" && value.length > 0 && value.length <= 512 &&
    !value.startsWith("/") && !value.startsWith("-") && !value.split("/").includes("node_modules") && !value.split("/").includes("..") && !/[\\:\x00-\x1f]/.test(value))
    .map(([name, entry]) => ({ name, entry }));
}

function verifiedBin(pkg: NodePackage, root: string, key: string): string {
  const entry = nodeBins(pkg).find(b => b.name === key)?.entry;
  if (!entry || !fs.lstatSync(path.join(root, entry), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("所选 MCP 命令不在已校验的软件包内");
  }
  if (!/\.[cm]?js$/i.test(entry)) {
    const file = fs.openSync(path.join(root, entry), "r");
    try {
      const head = Buffer.alloc(160);
      fs.readSync(file, head);
      if (!/^#!\s*(?:\/usr\/bin\/env\s+node|\/usr\/bin\/node)\s*\r?\n/.test(head.toString())) {
        throw new Error("MCP 入口仅支持 Node.js 程序");
      }
    } finally { fs.closeSync(file); }
  }
  return entry;
}
