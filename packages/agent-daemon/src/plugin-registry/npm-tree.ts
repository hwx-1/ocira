import { setTimeout as wait } from "node:timers/promises";
import path from "node:path";
import { readPackageTar, writePackageFiles } from "./package-tar.js";
import { planNodeTree } from "./npm-layout.js";
import { assertTarget, checkName, type RegistryDocument } from "./npm-requirements.js";
export { checkName } from "./npm-requirements.js";
import { readArchive, registryGet } from "./download.js";
import type { NpmVersionMetadata } from "./npm.js";

export interface NodePackage {
  name: string;
  version: string;
  bin?: string | Record<string, string>;
  os?: string | string[];
  cpu?: string | string[];
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optionalDependencies?: Record<string, string>;
}
type Counters = { expanded: number; compressed: number; entries: number };
const MiB = 1024 * 1024;
const maxPackages = 220;
const MAX_TARBALL_REDIRECTS = 2;

/** Official tarball CDN hosts that a pinned registry redirects to via 302. */
const TRUSTED_TARBALL_CDN_ORIGINS: Readonly<Record<string, ReadonlySet<string>>> = {
  "https://registry.npmmirror.com": new Set(["https://cdn.npmmirror.com"])
};

function allowedTarballOrigin(registryOriginUrl: string, targetOrigin: string): boolean {
  return targetOrigin === registryOriginUrl || Boolean(TRUSTED_TARBALL_CDN_ORIGINS[registryOriginUrl]?.has(targetOrigin));
}

function isAllowedTarballUrl(url: URL, registryOriginUrl: string): boolean {
  return allowedTarballOrigin(registryOriginUrl, url.origin) &&
    !url.username && !url.password && !url.hash && !url.search;
}

export function registryOrigin(base: string) {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("npm registry 必须使用 HTTPS 或本机回环地址");
  }
  return url.origin;
}

// Only parse regular package files. Never let tar restore ownership, links, devices or executable bits.
async function inspect(archive: Buffer, limits: Counters, expected: NpmVersionMetadata) {
  const { files, expanded } = await readPackageTar(archive, { source: "npm", budget: limits });
  const file = files.get("package.json");
  if (!file || file.length > MiB) throw new Error("npm 包清单缺失或超限");
  const pkg = JSON.parse(file.toString("utf8")) as NodePackage;
  if (pkg.name !== expected.name || pkg.version !== expected.version) throw new Error("npm 包内名称或版本与登记信息不一致");
  return { pkg, files, expanded };
}

export interface RegistryOptions { base: string; signal: AbortSignal; fetchImpl?: typeof fetch; nodeVersion?: string }
async function readPackage(url: string, opts: RegistryOptions, label: string, metadata = false, expectedOrigin?: string) {
  for (let attempt = 0; ; attempt++) {
    opts.signal.throwIfAborted();
    try {
      let current = url;
      let response: Response;
      for (let redirects = 0; ; redirects++) {
        response = await registryGet(current, metadata ? { accept: "application/vnd.npm.install-v1+json, application/json" } : {},
          opts.signal, opts.fetchImpl);
        if (!metadata && expectedOrigin && [301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location || redirects >= MAX_TARBALL_REDIRECTS) throw new RangeError(`HTTP ${response.status}`);
          let next: URL;
          try { next = new URL(location, current); } catch { throw new RangeError(`HTTP ${response.status}`); }
          if (!isAllowedTarballUrl(next, expectedOrigin)) throw new RangeError(`HTTP ${response.status}`);
          current = next.href;
          continue;
        }
        break;
      }
      if (response.ok) return await readArchive(response, "npm");
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429) throw new RangeError(`HTTP ${response.status}`);
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      opts.signal.throwIfAborted();
      if (attempt >= 2 || error instanceof RangeError) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const reason = error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? error.message : code || "传输失败";
        throw new Error(`下载 npm ${label} 失败（${reason}）`);
      }
      await wait(250 * (attempt + 1), undefined, { signal: opts.signal });
    }
  }
}

export async function metadataFor(name: string, opts: RegistryOptions, budget?: { remaining: number }) {
  checkName(name);
  registryOrigin(opts.base);
  const data = await readPackage(opts.base + "/" + name, opts, name, true);
  if (budget && (budget.remaining -= data.length) < 0) throw new Error("npm 元数据总量超限");
  return JSON.parse(data.toString("utf8")) as RegistryDocument;
}

/** Resolve without a shell, npm configuration, lifecycle scripts, git or filesystem dependencies.
 * Root versions are pinned by the review. Every dependency is integrity checked and recorded. */
export async function installNodeTree(root: NpmVersionMetadata, directory: string, opts: RegistryOptions,
  verify: (bytes: Buffer, dist: NpmVersionMetadata["dist"]) => void) {
  const limits = { entries: 0, compressed: 0, expanded: 0 };
  const origin = registryOrigin(opts.base);
  const metadataBudget = { remaining: 96 * MiB };
  const documents = new Map<string, ReturnType<typeof metadataFor>>();
  const archives = new Map<string, ReturnType<typeof inspect>>();
  const lock: Record<string, { name: string; version: string; integrity: string }> = {};

  async function document(name: string) {
    if (!documents.has(name)) {
      if (documents.size >= maxPackages) throw new Error("npm 依赖数量超限");
      documents.set(name, metadataFor(name, opts, metadataBudget));
    }
    return documents.get(name)!;
  }

  async function download(meta: NpmVersionMetadata) {
    const { dist } = meta;
    if (!dist?.tarball || !dist.integrity || typeof dist.integrity !== "string") throw new Error("npm 安装需要强完整性摘要");
    const url = new URL(dist.tarball);
    if (!isAllowedTarballUrl(url, origin)) throw new Error("npm 下载地址不属于确认的 registry");
    const bytes = await readPackage(url.href, opts, meta.name + "@" + meta.version, false, origin);
    if ((limits.compressed += bytes.length) > 80 * MiB) throw new Error("npm 依赖下载总量超限");
    verify(bytes, dist);
    const archive = await inspect(bytes, limits, meta);
    assertTarget(archive.pkg, opts.nodeVersion);
    return archive;
  }

  function archive(meta: NpmVersionMetadata) {
    opts.signal.throwIfAborted();
    checkName(meta.name);
    const identity = JSON.stringify([meta.name, meta.version, meta.dist?.tarball, meta.dist?.integrity]);
    if (!archives.has(identity)) archives.set(identity, download(meta));
    return archives.get(identity)!;
  }

  const layout = await planNodeTree(root, directory, {
    signal: opts.signal, maxPackages, document, manifest: async meta => (await archive(meta)).pkg
  });

  // Cached bytes are counted only once during download, but aliases can expand
  // them repeatedly on disk. Enforce the physical budget before the first write.
  let total = 0, count = 0;
  for (const { meta } of layout) {
    const data = await archive(meta);
    total += data.expanded;
    count += data.files.size;
    if (total > 200 * MiB || count > 18000) throw new Error("npm 依赖安装总量超限");
  }
  for (const { meta, directory: dest } of layout) {
    const { files } = await archive(meta);
    writePackageFiles(dest, files, opts.signal);
    lock[path.relative(directory, dest).split(path.sep).join("/") || "."] =
      { name: meta.name, version: meta.version, integrity: meta.dist.integrity! };
  }
  return { pkg: layout[0].pkg, lock };
}
