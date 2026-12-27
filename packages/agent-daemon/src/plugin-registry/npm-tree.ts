import fs from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";
import { maxSatisfying, satisfies, validRange } from "semver";
import { readArchive, registryGet } from "./download.js";
import type { NpmVersionMetadata } from "./npm.js";

export interface NodePackage {
  name: string;
  version: string;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optionalDependencies?: Record<string, string>;
}
type Installed = { directory: string; pkg: NodePackage; parent?: Installed };
type Counters = { expanded: number; compressed: number; entries: number };
const MiB = 1024 * 1024;
const maxPackages = 220;

export function checkName(name: string) {
  if (typeof name !== "string" || name.length > 214 ||
      !/^(?:@[a-zA-Z0-9_-][\w.-]*\/)?[a-zA-Z0-9_-][\w.-]*$/.test(name) ||
      name.split("/").some(p => p.endsWith(".") || p === "node_modules")) throw new Error("非法 npm 包名");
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
async function unpack(archive: Buffer, directory: string, limits: Counters, expected: NpmVersionMetadata) {
  const bytes = gunzipSync(archive, { maxOutputLength: 64 * MiB });
  // tar auto-detects compression. Never feed it a second compressed stream.
  if (bytes.readUInt16BE(0) === 0x1f8b || bytes.readUInt32BE(0) === 0x28b52ffd) throw new Error("npm 不支持嵌套压缩");
  if ((limits.expanded += bytes.length) > 200 * MiB) throw new Error("npm 依赖解压总量超限");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({ strict: true, onReadEntry(entry) {
      if (++limits.entries > 18000) throw new Error("npm 包文件数量超限");
      // macOS tar emits non-payload AppleDouble records, including one outside package/.
      if (entry.type === "File" && path.posix.basename(entry.path).startsWith("._")) return entry.resume();
      const parts = entry.path.replace(/\/$/, "").split("/");
      if (parts.shift() !== "package" || parts.some(p => !p || p === "." || p === ".." ||
          /[\\:\x00-\x1f]/.test(p) || /[. ]$/.test(p) || /^(node_modules|\.myagent-install\.json)$/i.test(p))) {
        throw new Error("npm 包包含不安全或保留路径");
      }
      if (entry.type === "Directory") return entry.resume();
      if (entry.type !== "File" || !parts.length || entry.size > 32 * MiB) throw new Error("npm 包只允许普通文件");
      const file = path.join(directory, ...parts);
      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      entry.on("end", () => {
        const data = Buffer.concat(chunks);
        if (data.length !== entry.size) throw new Error("npm 文件长度异常");
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, data, { mode: 0o600, flag: "wx" });
      });
    } });
    parser.once("error", reject);
    parser.once("end", resolve);
    parser.end(bytes);
  });
  const file = path.join(directory, "package.json");
  if (!fs.existsSync(file) || fs.statSync(file).size > MiB) throw new Error("npm 包清单缺失或超限");
  const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as NodePackage;
  if (pkg.name !== expected.name || pkg.version !== expected.version) throw new Error("npm 包内名称或版本与登记信息不一致");
  return pkg;
}

function requirements(pkg: NodePackage) {
  const direct = pkg.dependencies ?? {};
  const peers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) =>
    !pkg.peerDependenciesMeta?.[name]?.optional && !Object.hasOwn(direct, name));
  return [...Object.entries(direct), ...peers].filter(([name]) => !Object.hasOwn(pkg.optionalDependencies ?? {}, name));
}

export interface RegistryOptions { base: string; signal: AbortSignal; fetchImpl?: typeof fetch }
async function readPackage(url: string, opts: RegistryOptions, label: string, metadata = false) {
  for (let attempt = 0; ; attempt++) {
    opts.signal.throwIfAborted();
    try {
      const response = await registryGet(url, metadata ? { accept: "application/vnd.npm.install-v1+json, application/json" } : {},
        opts.signal, opts.fetchImpl);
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
  return JSON.parse(data.toString("utf8")) as { "dist-tags"?: Record<string, string>; versions: Record<string, NpmVersionMetadata> };
}

/** Resolve without a shell, npm configuration, lifecycle scripts, git or filesystem dependencies.
 * Root versions are pinned by the review. Every dependency is integrity checked and recorded. */
export async function installNodeTree(root: NpmVersionMetadata, directory: string, opts: RegistryOptions,
  verify: (bytes: Buffer, dist: NpmVersionMetadata["dist"]) => void) {
  const limits = { entries: 0, compressed: 0, expanded: 0 };
  const origin = registryOrigin(opts.base);
  const metadataBudget = { remaining: 96 * MiB };
  const documents = new Map<string, ReturnType<typeof metadataFor>>();
  const slots = new Map<string, Installed>();
  const lock: Record<string, { name: string; version: string; integrity: string }> = {};
  async function materialize(meta: NpmVersionMetadata, destination: string, parent?: Installed) {
    if (!meta.dist?.tarball || typeof meta.dist.integrity !== "string") throw new Error("npm 安装需要强完整性摘要");
    const url = new URL(meta.dist.tarball);
    if (url.origin !== origin || url.username || url.password || url.hash || url.search) throw new Error("npm 下载地址不属于确认的 registry");
    const bytes = await readPackage(url.href, opts, meta.name + "@" + meta.version);
    if ((limits.compressed += bytes.length) > 80 * MiB) throw new Error("npm 依赖下载总量超限");
    verify(bytes, meta.dist);
    const pkg = await unpack(bytes, destination, limits, meta);
    lock[path.relative(directory, destination).split(path.sep).join("/") || "."] =
      { name: meta.name, version: meta.version, integrity: meta.dist.integrity };
    return { pkg, directory: destination, parent };
  }
  const first = await materialize(root, directory);
  let level: Installed[] = [first];
  for (let depth = 0; level.length; depth++) {
    if (depth > 24) throw new Error("npm 依赖嵌套过深");
    const next: Installed[] = [];
    const requests = level.flatMap(owner => requirements(owner.pkg).map(([name, range]) => ({ owner, name, range })));
    if (requests.length > 2000) throw new Error("npm 依赖声明过多");
    for (let i = 0; i < requests.length; i += 8) {
      opts.signal.throwIfAborted();
      const batch = requests.slice(i, i + 8);
      const pending = new Map<string, { parent: Installed; meta: NpmVersionMetadata }>();
      const descriptors = await Promise.all(batch.map(async ({ name, range }) => {
        checkName(name);
        if (typeof range !== "string" || range.length > 256 || !validRange(range)) throw new Error(`不支持的 npm 依赖来源 ${name}`);
        if (!documents.has(name)) {
          if (documents.size >= maxPackages) throw new Error("npm 依赖数量超限");
          documents.set(name, metadataFor(name, opts, metadataBudget));
        }
        const doc = await documents.get(name)!;
        const version = maxSatisfying(Object.keys(doc.versions), range);
        const meta = version && doc.versions[version];
        if (!meta || meta.name !== name || meta.version !== version) throw new Error(`未找到兼容依赖 ${name}@${range}`);
        return meta;
      }));
      for (const [index, { owner, name, range }] of batch.entries()) {
        let parent: Installed | undefined = owner;
        while (parent) {
          const dest = path.join(parent.directory, "node_modules", name);
          const occupied = slots.get(dest)?.pkg ?? pending.get(dest)?.meta;
          if (occupied) {
            if (satisfies(occupied.version, range)) parent = undefined;
            else if (parent === owner) throw new Error(`依赖冲突 ${name}`);
            else parent = owner;
            break;
          }
          if (!parent.parent) break;
          parent = parent.parent;
        }
        if (!parent) continue;
        const dest = path.join(parent.directory, "node_modules", name);
        pending.set(dest, { parent, meta: descriptors[index] });
      }
      if (slots.size + pending.size > maxPackages) throw new Error("npm 依赖数量超限");
      // Do not release or clean a staging directory until all writers have settled.
      const results = await Promise.allSettled([...pending].map(([dest, { meta, parent }]) => materialize(meta, dest, parent)));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        slots.set(result.value.directory, result.value);
        next.push(result.value);
      }
    }
    level = next;
  }
  return { pkg: first.pkg, lock };
}
