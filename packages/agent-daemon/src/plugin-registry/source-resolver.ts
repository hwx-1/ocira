import type { PluginPackageOrigin } from "@myagent/protocol-sdk/plugin-kernel";
import { githubInstallKey } from "./managed-origin.js";
import { directoryIdentity, packageIdentity } from "./package-identity.js";
import { createHash } from "node:crypto";
import { checkRepositoryPath, readPackageTar, writePackageFiles } from "./package-tar.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { looksLikeMcpImport, parseNpmImport, parseNpmPackageSpec } from "@myagent/protocol-sdk/plugin-kernel";
import { downloadGitHubArchive, readGitHubRepo } from "./github-network.js";
import { publishPluginDirectory, safePluginInstallDir } from "./install.js";
import { registrySearchText, resolveNpmVersion, searchNpmPlugins } from "./npm.js";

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
  mcpArgs?: string[];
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
        const ref = decodeURIComponent(parts[3]);
        const rest = parts.slice(4).map(decodeURIComponent);
        if (parts[2] === "blob" && rest.length > 0 && ["SKILL.md", "plugin.json", "dsh-plugin.json", "package.json"].includes(rest[rest.length - 1])) {
          rest.pop();
        }
        const subpath = rest.length > 0 ? rest.join("/") : undefined;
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

export { parseNpmPackageSpec };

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

  try {
    const { manifest, name, version, description } = directoryIdentity(resolvedPath);
    return {
      id: `local:folder:${resolvedPath}`,
      name,
      version,
      description: description || `本地插件目录（${manifest}）：${resolvedPath}`,
      sourceType: "folder",
      sourceLabel: `本地目录 (${manifest})`,
      exactMatch: true,
      sourcePath: resolvedPath
    };
  } catch {
    // Keep legacy multi-file expert directories discoverable.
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

  if (!input) {
    return { input: "", detectedKind: "empty", registry, candidates: [] };
  }

  // A pasted launch config must never reach registry search as free text,
  // including when unsupported or incomplete. Parse before any network call.
  const launch = looksLikeMcpImport(input) ? parseNpmImport(input) : undefined;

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
    let defaultBranch = gh.ref || "HEAD";
    try {
      const repoInfo = await readGitHubRepo(gh.owner, gh.repo, options);
      if (repoInfo?.description) description = repoInfo.description;
      if (!gh.ref && repoInfo?.default_branch) defaultBranch = repoInfo.default_branch;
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
  const npmUrl = launch ?? parseNpmUrlInput(input);
  if (npmUrl) {
    try {
      const meta = await resolveNpmVersion(npmUrl.packageName, npmUrl.version ?? "latest", registry, options.signal);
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
            sourceLabel: launch ? "MCP · npm" : "npm 精确匹配",
            ...(launch?.mcpArgs && { mcpArgs: launch.mcpArgs }),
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
  const query = spec?.packageName ?? registrySearchText(input);
  const candidates: PluginInstallCandidate[] = [];
  const seenNames = new Set<string>();
  const errors: string[] = [];

  const [exactResult, searchResult] = await Promise.allSettled([
    spec ? resolveNpmVersion(spec.packageName, spec.version ?? "latest", registry, options.signal) : Promise.resolve(null),
    searchNpmPlugins(query, { registry, size: limit, signal: options.signal })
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
  origin: Extract<PluginPackageOrigin, { kind: "github" }>;
  packageName: string;
  version: string;
  directory: string;
  integrity: string;
  managed: true;
  manifestPath: string;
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
  if (![owner, repo].every(part => /^[a-zA-Z0-9._-]{1,255}$/.test(part) && part !== "." && part !== "..")) {
    throw new Error("非法 GitHub 仓库名");
  }
  if (ref.length > 1024 || !/^[a-zA-Z0-9._/-]+$/.test(ref) || ref.includes("..")) {
    throw new Error("非法 GitHub 分支/标签引用");
  }
  checkRepositoryPath(options.subpath);

  const installKey = githubInstallKey(owner, repo, options.subpath);
  const directory = safePluginInstallDir(options.myagentHome, installKey);
  const buffer = await downloadGitHubArchive(owner, repo, ref, options);
  options.signal?.throwIfAborted();
  const integrity = `sha256-${createHash("sha256").update(buffer).digest("base64")}`;
  const { files } = await readPackageTar(buffer, {
    source: "GitHub", budget: { entries: 0, expanded: 0 }, subpath: options.subpath
  });
  const { manifest, packageName, version, declaredVersion } = packageIdentity(name => files.get(name), ref);
  const origin: InstalledGitHubPlugin["origin"] = {
    kind: "github", owner: owner.toLowerCase(), repo: repo.toLowerCase(), packageName, ref, integrity,
    ...(options.subpath && { subpath: options.subpath }), ...(declaredVersion && { version: declaredVersion })
  };
  options.signal?.throwIfAborted();
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(path.dirname(directory), ".github-"));
  const packageRoot = path.join(tmp, "package");
  try {
    writePackageFiles(packageRoot, files, options.signal);
    fs.writeFileSync(
      path.join(packageRoot, ".myagent-install.json"),
      JSON.stringify({
        packageName,
        version,
        installedAt: Date.now(),
        integrity,
        origin,
        source: `https://github.com/${owner}/${repo}`,
        ref,
        ...(options.subpath ? { subpath: options.subpath } : {}),
        scriptsExecuted: false
      }, null, 2),
      { mode: 0o600, flag: "wx" }
    );
    publishPluginDirectory(packageRoot, directory);

    return {
      origin,
      packageName,
      version,
      directory,
      integrity,
      managed: true,
      manifestPath: path.join(directory, manifest)
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
