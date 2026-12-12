import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLexicalPathWithinRoot } from "@myagent/protocol-sdk/plugin-kernel";
import { safePluginInstallDir } from "./install.js";
import { resolveNpmVersion, searchNpmPlugins } from "./npm.js";

export const NPM_REGISTRY_MIRROR_CN = "https://registry.npmmirror.com";
export const NPM_REGISTRY_OFFICIAL = "https://registry.npmjs.org";

export type ResolvedPluginKind = "empty" | "local" | "github" | "npm" | "search";

export interface PluginInstallCandidate {
  id: string;
  name: string;
  version: string;
  description: string;
  sourceType: "npm" | "github" | "folder" | "zip" | "legacy-expert";
  sourceLabel: string;
  exactMatch?: boolean;
  publisher?: string;
  repositoryUrl?: string;
  npmUrl?: string;
  date?: string;
  /** npm 安装所需字段 */
  packageName?: string;
  registry?: string;
  integrity?: string;
  /** GitHub 安装所需字段 */
  github?: {
    owner: string;
    repo: string;
    ref?: string;
    subpath?: string;
  };
  /** 本地安装所需字段 */
  sourcePath?: string;
}

export interface ResolvePluginSourceResult {
  input: string;
  detectedKind: ResolvedPluginKind;
  registry: string;
  candidates: PluginInstallCandidate[];
  hint?: string;
}

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;

export interface ParsedGitHubTarget {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
}

/** 识别 GitHub URL / git@github.com / github:owner/repo 格式。 */
export function parseGitHubInput(raw: string): ParsedGitHubTarget | null {
  const input = raw.trim();
  if (!input) return null;

  // github:owner/repo#ref
  const short = /^github:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(?:\.git)?(?:#([a-zA-Z0-9._/-]+))?$/.exec(input);
  if (short) {
    return { owner: short[1], repo: short[2], ...(short[3] ? { ref: short[3] } : {}) };
  }

  // git@github.com:owner/repo.git
  const ssh = /^git@github\.com:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(?:\.git)?$/.exec(input);
  if (ssh) {
    return { owner: ssh[1], repo: ssh[2] };
  }

  // https://github.com/owner/repo(/tree/ref(/subpath)?)?
  if (/^https?:\/\/(?:www\.)?github\.com\//i.test(input)) {
    try {
      const url = new URL(input);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/i, "");
      if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) return null;
      if ((parts[2] === "tree" || parts[2] === "blob") && parts[3]) {
        const ref = parts[3];
        const subpath = parts.length > 4 ? parts.slice(4).join("/") : undefined;
        return { owner, repo, ref, ...(subpath ? { subpath } : {}) };
      }
      return { owner, repo };
    } catch {
      return null;
    }
  }
  return null;
}

/** 识别 npmjs.com / npmmirror.com 包页面 URL。 */
export function parseNpmUrlInput(raw: string): { packageName: string; version?: string } | null {
  const input = raw.trim();
  if (!/^https?:\/\/(?:www\.)?(?:npmjs\.com|npmmirror\.com)\/package\//i.test(input)) return null;
  try {
    const url = new URL(input);
    const after = url.pathname.replace(/^\/package\//i, "").replace(/\/+$/, "");
    if (!after) return null;
    const parts = after.split("/").filter(Boolean);
    if (parts[0]?.startsWith("@") && parts.length >= 2) {
      const packageName = `${parts[0]}/${parts[1]}`;
      const version = parts[2] === "v" && parts[3] ? parts[3] : undefined;
      return { packageName, ...(version ? { version } : {}) };
    }
    const packageName = parts[0];
    const version = parts[1] === "v" && parts[2] ? parts[2] : undefined;
    return packageName ? { packageName, ...(version ? { version } : {}) } : null;
  } catch {
    return null;
  }
}

/** 识别本地文件系统路径。 */
export function parseLocalPathInput(raw: string): string | null {
  const input = raw.trim();
  if (!input) return null;
  if (input.startsWith("file://")) {
    try {
      return fileURLToPath(input);
    } catch {
      return null;
    }
  }
  if (input.startsWith("~/")) {
    return path.join(os.homedir(), input.slice(2));
  }
  if (
    input.startsWith("/") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/.test(input)
  ) {
    return path.resolve(input);
  }
  return null;
}

/** 解析类似 `pkg@1.2.3` 或 `@scope/pkg@1.2.3` 的 npm 包规格。 */
export function parseNpmPackageSpec(raw: string): { packageName: string; version?: string } | null {
  const input = raw.trim();
  if (!input || /\s/.test(input)) return null;
  const match = /^((?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+)(?:@([a-zA-Z0-9._+-]+))?$/.exec(input);
  if (!match) return null;
  return { packageName: match[1], ...(match[2] ? { version: match[2] } : {}) };
}

function readLocalPluginPreview(resolvedPath: string): PluginInstallCandidate | null {
  if (!fs.existsSync(resolvedPath)) return null;
  const stat = fs.statSync(resolvedPath);
  if (stat.isFile() && resolvedPath.toLowerCase().endsWith(".zip")) {
    const baseName = path.basename(resolvedPath, ".zip");
    return {
      id: `local:zip:${resolvedPath}`,
      name: baseName,
      version: "local",
      description: `本地压缩包：${resolvedPath}`,
      sourceType: "zip",
      sourceLabel: "本地 .zip",
      exactMatch: true,
      sourcePath: resolvedPath
    };
  }
  if (!stat.isDirectory()) return null;

  for (const manifestFile of ["plugin.json", "package.json", "dsh-plugin.json"]) {
    const full = path.join(resolvedPath, manifestFile);
    if (!fs.existsSync(full)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
      const name = String(raw.name ?? raw.id ?? path.basename(resolvedPath));
      const version = String(raw.version ?? "0.0.0");
      const description = typeof raw.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : `本地插件目录（${manifestFile}）：${resolvedPath}`;
      return {
        id: `local:folder:${resolvedPath}`,
        name,
        version,
        description,
        sourceType: "folder",
        sourceLabel: `本地目录 (${manifestFile})`,
        exactMatch: true,
        sourcePath: resolvedPath
      };
    } catch {
      // 清单损坏时仍展示目录条目，由安装/扫描阶段报错定位
    }
  }

  const mdFiles = fs.readdirSync(resolvedPath).filter((f) => f.endsWith(".md"));
  if (mdFiles.length > 0) {
    return {
      id: `local:legacy:${resolvedPath}`,
      name: path.basename(resolvedPath),
      version: "local",
      description: `检测到 ${mdFiles.length} 个专家/技能 Markdown 文件：${resolvedPath}`,
      sourceType: "legacy-expert",
      sourceLabel: "本地技能包",
      exactMatch: true,
      sourcePath: resolvedPath
    };
  }

  return {
    id: `local:folder:${resolvedPath}`,
    name: path.basename(resolvedPath),
    version: "local",
    description: `本地目录：${resolvedPath}`,
    sourceType: "folder",
    sourceLabel: "本地目录",
    exactMatch: true,
    sourcePath: resolvedPath
  };
}

/**
 * 自动识别用户输入的插件名称、npm 包名、GitHub URL 或本地路径，
 * 返回可供桌面端直接点击安装的候选列表（只读探测，不执行任何插件代码）。
 */
export async function resolvePluginSource(
  rawInput: string,
  options: {
    registry?: string;
    limit?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<ResolvePluginSourceResult> {
  const input = rawInput.trim();
  const registry = (options.registry || process.env.MYAGENT_NPM_REGISTRY || NPM_REGISTRY_MIRROR_CN).replace(/\/+$/, "");
  const limit = Math.max(1, Math.min(20, options.limit ?? 8));
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!input) {
    return { input: "", detectedKind: "empty", registry, candidates: [] };
  }

  // 1. 本地路径
  const localPath = parseLocalPathInput(input);
  if (localPath) {
    const preview = readLocalPluginPreview(localPath);
    if (!preview) {
      return {
        input,
        detectedKind: "local",
        registry,
        candidates: [],
        hint: `本地路径不存在或无法读取：${localPath}`
      };
    }
    return { input, detectedKind: "local", registry, candidates: [preview] };
  }

  // 2. GitHub 仓库 URL / github:owner/repo / git@github.com
  const gh = parseGitHubInput(input);
  if (gh) {
    let description = `GitHub 仓库 ${gh.owner}/${gh.repo}${gh.subpath ? ` (${gh.subpath})` : ""}`;
    let defaultBranch = gh.ref || "main";
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const resp = await fetchImpl(`https://api.github.com/repos/${gh.owner}/${gh.repo}`, {
          signal: options.signal ?? controller.signal,
          headers: { accept: "application/vnd.github+json", "user-agent": "my-agent-platform" }
        });
        if (resp.ok) {
          const repoInfo = await resp.json() as { description?: string | null; default_branch?: string };
          if (repoInfo.description) description = repoInfo.description;
          if (!gh.ref && repoInfo.default_branch) defaultBranch = repoInfo.default_branch;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // 网络受限或 GitHub API 限流时降级，仍允许用户点击安装
    }

    return {
      input,
      detectedKind: "github",
      registry,
      candidates: [
        {
          id: `github:${gh.owner}/${gh.repo}@${defaultBranch}${gh.subpath ? `:${gh.subpath}` : ""}`,
          name: gh.subpath ? `${gh.repo}/${gh.subpath.split("/").pop()}` : `${gh.owner}/${gh.repo}`,
          version: defaultBranch,
          description,
          sourceType: "github",
          sourceLabel: "GitHub 仓库",
          exactMatch: true,
          publisher: gh.owner,
          repositoryUrl: `https://github.com/${gh.owner}/${gh.repo}`,
          github: { owner: gh.owner, repo: gh.repo, ref: defaultBranch, ...(gh.subpath ? { subpath: gh.subpath } : {}) }
        }
      ]
    };
  }

  // 3. npmjs / npmmirror 包链接
  const npmUrl = parseNpmUrlInput(input);
  if (npmUrl) {
    try {
      const meta = await resolveNpmVersion(npmUrl.packageName, npmUrl.version ?? "latest", registry);
      const integrity = meta.dist.integrity ?? meta.dist.shasum;
      return {
        input,
        detectedKind: "npm",
        registry,
        candidates: [
          {
            id: `npm:${meta.name}@${meta.version}`,
            name: meta.name,
            version: meta.version,
            description: meta.description || `npm 包 ${meta.name}`,
            sourceType: "npm",
            sourceLabel: "npm 精确匹配",
            exactMatch: true,
            packageName: meta.name,
            registry,
            integrity,
            npmUrl: `https://www.npmjs.com/package/${meta.name}`
          }
        ]
      };
    } catch (error) {
      return {
        input,
        detectedKind: "npm",
        registry,
        candidates: [],
        hint: error instanceof Error ? error.message : String(error)
      };
    }
  }

  // 4. 插件名 / npm 包名 / 关键词搜索（并行尝试精确包名解析 + registry 搜索）
  const spec = parseNpmPackageSpec(input);
  const candidates: PluginInstallCandidate[] = [];
  const seenNames = new Set<string>();
  const errors: string[] = [];

  const [exactResult, searchResult] = await Promise.allSettled([
    spec ? resolveNpmVersion(spec.packageName, spec.version ?? "latest", registry) : Promise.resolve(null),
    searchNpmPlugins(spec ? spec.packageName : input, { registry, size: limit, signal: options.signal })
  ]);

  if (exactResult.status === "fulfilled" && exactResult.value) {
    const meta = exactResult.value;
    seenNames.add(meta.name);
    candidates.push({
      id: `npm:${meta.name}@${meta.version}`,
      name: meta.name,
      version: meta.version,
      description: meta.description || `npm 包 ${meta.name}`,
      sourceType: "npm",
      sourceLabel: "精确匹配",
      exactMatch: true,
      packageName: meta.name,
      registry,
      integrity: meta.dist.integrity ?? meta.dist.shasum,
      npmUrl: `https://www.npmjs.com/package/${meta.name}`
    });
  }

  if (searchResult.status === "fulfilled") {
    for (const hit of searchResult.value) {
      if (seenNames.has(hit.name)) continue;
      seenNames.add(hit.name);
      candidates.push({
        id: `npm:${hit.name}@${hit.version}`,
        name: hit.name,
        version: hit.version,
        description: hit.description || `npm 包 ${hit.name}`,
        sourceType: "npm",
        sourceLabel: "npm Registry",
        publisher: hit.publisher,
        repositoryUrl: hit.links?.repository,
        npmUrl: hit.links?.npm ?? `https://www.npmjs.com/package/${hit.name}`,
        date: hit.date,
        packageName: hit.name,
        registry
      });
    }
  } else {
    errors.push(searchResult.reason instanceof Error ? searchResult.reason.message : String(searchResult.reason));
  }

  return {
    input,
    detectedKind: candidates.some((c) => c.exactMatch) ? "npm" : "search",
    registry,
    candidates: candidates.slice(0, limit),
    ...(candidates.length === 0 && errors.length > 0 ? { hint: errors[0] } : {})
  };
}

export interface InstalledGitHubPlugin {
  packageName: string;
  version: string;
  directory: string;
  integrity: string;
  managed: true;
  manifestPath?: string;
}

/**
 * 从 GitHub 仓库 tarball 下载并安全解压到受管目录（不执行任何 install/postinstall 脚本）。
 */
export async function installGitHubPlugin(options: {
  myagentHome: string;
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<InstalledGitHubPlugin> {
  const { owner, repo } = options;
  const ref = (options.ref || "HEAD").trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) {
    throw new Error("非法 GitHub 仓库名");
  }
  if (!/^[a-zA-Z0-9._/-]+$/.test(ref) || ref.includes("..")) {
    throw new Error("非法 GitHub 分支/标签引用");
  }
  if (options.subpath && (options.subpath.startsWith("/") || options.subpath.split(/[\\/]/).includes(".."))) {
    throw new Error("非法 GitHub 子目录路径");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const tarballUrl = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodeURIComponent(ref)}`;
  const response = await fetchImpl(tarballUrl, {
    signal: options.signal,
    headers: { "user-agent": "my-agent-platform" }
  });
  if (!response.ok) {
    throw new Error(`下载 GitHub 仓库压缩包失败: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_ARCHIVE_BYTES) throw new Error("GitHub 仓库超过 50MB 限制");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error("GitHub 仓库超过 50MB 限制");

  const integrity = `sha256-${createHash("sha256").update(buffer).digest("base64")}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-github-"));
  const tarball = path.join(tmp, "repo.tar.gz");

  try {
    fs.writeFileSync(tarball, buffer, { mode: 0o600 });
    const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    for (const entry of listing.split("\n")) {
      const name = entry.trim();
      if (!name) continue;
      if (name.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(name) || name.split(/[\\/]/).includes("..")) {
        throw new Error(`GitHub 压缩包包含不安全路径: ${name}`);
      }
    }
    const extractDir = path.join(tmp, "extract");
    fs.mkdirSync(extractDir, { mode: 0o700 });
    execFileSync("tar", ["-xzf", tarball, "-C", extractDir, "--no-same-owner", "--no-same-permissions"], { stdio: "pipe" });

    const topEntries = fs.readdirSync(extractDir).filter((name) => !name.startsWith("."));
    const repoRoot = topEntries.length === 1 && fs.statSync(path.join(extractDir, topEntries[0])).isDirectory()
      ? path.join(extractDir, topEntries[0])
      : extractDir;

    const packageRoot = options.subpath ? path.resolve(repoRoot, options.subpath) : repoRoot;
    if (!isLexicalPathWithinRoot(repoRoot, packageRoot) || !fs.existsSync(packageRoot)) {
      throw new Error(`GitHub 仓库中不存在目标子目录: ${options.subpath}`);
    }

    const installKey = options.subpath
      ? `github-${owner}-${repo}-${options.subpath.replace(/[^a-zA-Z0-9._-]/g, "-")}`
      : `github-${owner}-${repo}`;
    const directory = safePluginInstallDir(options.myagentHome, installKey);
    fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
    fs.renameSync(packageRoot, directory);

    let packageName = `${owner}/${repo}`;
    let version = ref;
    const manifestPath = ["plugin.json", "package.json", "dsh-plugin.json"]
      .map((file) => path.join(directory, file))
      .find((file) => fs.existsSync(file));

    if (manifestPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        if (typeof parsed.name === "string" && parsed.name.trim()) packageName = parsed.name.trim();
        if (typeof parsed.version === "string" && parsed.version.trim()) version = parsed.version.trim();
      } catch {
        // 保留默认仓库名与 ref
      }
    }

    fs.writeFileSync(
      path.join(directory, ".myagent-install.json"),
      JSON.stringify({
        packageName,
        version,
        installedAt: Date.now(),
        integrity,
        source: `https://github.com/${owner}/${repo}`,
        ref,
        ...(options.subpath ? { subpath: options.subpath } : {}),
        scriptsExecuted: false
      }, null, 2),
      { mode: 0o600 }
    );

    return {
      packageName,
      version,
      directory,
      integrity,
      managed: true,
      ...(manifestPath ? { manifestPath } : {})
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
