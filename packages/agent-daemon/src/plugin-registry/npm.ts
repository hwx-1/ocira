import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safePluginInstallDir } from "./install.js";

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
}

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;

function registryBase(registry?: string): string {
  return (registry || process.env.MYAGENT_NPM_REGISTRY || DEFAULT_REGISTRY).replace(/\/+$/, "");
}

function assertPublicRegistryAllowed(registry: string): void {
  // 测试可显式使用 127.0.0.1；这里不做 SSRF 限制，因为 registry 是用户显式配置的安装来源。
  if (!/^https?:\/\//.test(registry)) throw new Error("npm registry 必须是 http(s) URL");
}

export async function searchNpmPlugins(query: string, options: { registry?: string; size?: number; signal?: AbortSignal } = {}): Promise<NpmSearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const base = registryBase(options.registry);
  assertPublicRegistryAllowed(base);
  const url = new URL("/-/v1/search", `${base}/`);
  url.searchParams.set("text", q);
  url.searchParams.set("size", String(Math.max(1, Math.min(50, options.size ?? 20))));
  const response = await fetch(url, { signal: options.signal, headers: { accept: "application/json" } });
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

export async function resolveNpmVersion(packageName: string, version = "latest", registry?: string): Promise<NpmVersionMetadata> {
  if (!/^(@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(packageName)) throw new Error("非法 npm 包名");
  const base = registryBase(registry);
  assertPublicRegistryAllowed(base);
  const response = await fetch(`${base}/${encodeURIComponent(packageName).replace("%2F", "/")}`, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`读取 npm 包元数据失败: HTTP ${response.status}`);
  const document = await response.json() as { "dist-tags"?: Record<string, string>; versions?: Record<string, NpmVersionMetadata> };
  const selected = version === "latest" ? document["dist-tags"]?.latest : version;
  if (!selected || !document.versions?.[selected]) throw new Error(`npm 版本不存在: ${packageName}@${version}`);
  return document.versions[selected];
}

export function verifyTarballIntegrity(buffer: Buffer, dist: NpmVersionMetadata["dist"]): void {
  if (dist.integrity) {
    const [algorithm, expectedBase64] = dist.integrity.split("-", 2);
    if (!["sha512", "sha384", "sha256"].includes(algorithm) || !expectedBase64) throw new Error(`不支持的 integrity: ${algorithm}`);
    const actual = createHash(algorithm).update(buffer).digest("base64");
    if (actual !== expectedBase64) throw new Error("npm 包 integrity 校验失败，已中止安装");
    return;
  }
  if (dist.shasum) {
    const actual = createHash("sha1").update(buffer).digest("hex");
    if (actual !== dist.shasum) throw new Error("npm 包 shasum 校验失败，已中止安装");
    return;
  }
  throw new Error("npm 包缺少 integrity/shasum，拒绝安装");
}

export interface InstalledNpmPlugin {
  packageName: string;
  version: string;
  directory: string;
  integrity: string;
  dependencies: Record<string, string>;
  /** npm 包解压后始终位于受管目录；manifest 供安装后只读扫描。 */
  managed: true;
  manifestPath?: string;
}

/**
 * 下载并解压 registry tarball 到受管目录。不会运行 npm install / postinstall；
 * 未随包携带的 dependencies 会被记录，由兼容检测明确标记缺失，而不是假装可用。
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
}): Promise<InstalledNpmPlugin> {
  const metadata = await resolveNpmVersion(options.packageName, options.version, options.registry);
  const resolvedIntegrity = metadata.dist.integrity ?? metadata.dist.shasum;
  if (options.expectedIntegrity && options.expectedIntegrity !== resolvedIntegrity) {
    throw new Error("包版本或完整性摘要与用户确认不一致，请重新确认");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(metadata.dist.tarball, { signal: options.signal });
  if (!response.ok) throw new Error(`下载 npm tarball 失败: HTTP ${response.status}`);
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_PACKAGE_BYTES) throw new Error("npm 包超过 50MB 限制");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_PACKAGE_BYTES) throw new Error("npm 包超过 50MB 限制");
  verifyTarballIntegrity(buffer, metadata.dist);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-npm-"));
  const tarball = path.join(tmp, "package.tgz");
  try {
    fs.writeFileSync(tarball, buffer, { mode: 0o600 });
    let listing = "";
    try {
      listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      throw new Error(`无法读取 npm tarball: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const entry of listing.split("\n")) {
      const name = entry.trim();
      if (!name) continue;
      if (name.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(name) || name.split(/[\\/]/).includes("..")) {
        throw new Error(`npm tarball 包含不安全路径: ${name}`);
      }
    }
    const extractDir = path.join(tmp, "extract");
    fs.mkdirSync(extractDir, { mode: 0o700 });
    execFileSync("tar", ["-xzf", tarball, "-C", extractDir, "--no-same-owner", "--no-same-permissions"], { stdio: "pipe" });
    const packageRoot = path.join(extractDir, "package");
    if (!fs.existsSync(path.join(packageRoot, "package.json"))) throw new Error("npm tarball 缺少 package/package.json");
    const directory = safePluginInstallDir(options.myagentHome, metadata.name);
    fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
    fs.renameSync(packageRoot, directory);
    const installRecord = {
      packageName: metadata.name,
      version: metadata.version,
      installedAt: Date.now(),
      integrity: metadata.dist.integrity ?? metadata.dist.shasum,
      source: metadata.dist.tarball,
      scriptsExecuted: false,
      dependencies: metadata.dependencies ?? {}
    };
    fs.writeFileSync(path.join(directory, ".myagent-install.json"), JSON.stringify(installRecord, null, 2), { mode: 0o600 });
    const manifestPath = ["plugin.json", "package.json", "dsh-plugin.json"]
      .map((file) => path.join(directory, file))
      .find((file) => fs.existsSync(file));
    return {
      packageName: metadata.name,
      version: metadata.version,
      directory,
      integrity: installRecord.integrity!,
      dependencies: metadata.dependencies ?? {},
      managed: true,
      ...(manifestPath ? { manifestPath } : {})
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
