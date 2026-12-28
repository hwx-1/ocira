import { PluginPackageOriginSchema, type PluginPackageOrigin, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

type Origin = PluginPackageOrigin;
type Repository = Extract<Origin, { kind: "github" }>;

/** Repository names are case-insensitive. The path inside a Git tree is not.
 * A ref changes the installed revision, never the directory being updated. */
function repositoryKey(owner: string, repo: string, subpath?: string) {
  return JSON.stringify(["github", owner.toLowerCase(), repo.toLowerCase(), subpath ?? ""]);
}

export function githubInstallKey(owner: string, repo: string, subpath?: string) {
  const hash = createHash("sha256").update(repositoryKey(owner, repo, subpath)).digest("hex");
  // Keep the prefix readable and bounded even for long and non-ASCII subpaths.
  const label = (owner + "-" + repo).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
  return "github-" + label + "-" + hash;
}

function location(origin: Origin) {
  if (origin.kind === "github") return repositoryKey(origin.owner, origin.repo, origin.subpath);
  return JSON.stringify([origin.kind, origin.kind === "npm" ? origin.registry : "", origin.packageName]);
}

function receipt(root: string) {
  const file = path.join(root, ".myagent-install.json");
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) return;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* A damaged receipt conveys no ownership. */ }
}

/** A receipt can veto a replacement, never grant trust. The source stored by
 * the host in SQLite is authoritative. Legacy receipts are used for matching
 * only and upgrading them necessarily changes the reviewed fingerprint. */
function belongsTo(directory: string, next: Origin): boolean {
  const saved = receipt(directory);
  if (!saved || saved.scriptsExecuted !== false) return false;
  if (saved.origin !== undefined) {
    const parsed = PluginPackageOriginSchema.safeParse(saved.origin);
    return parsed.success && location(parsed.data) === location(next);
  }
  if (next.kind === "github") return typeof saved.ref === "string" &&
    typeof saved.source === "string" && saved.source.toLowerCase() === `https://github.com/${next.owner}/${next.repo}` &&
    saved.subpath === next.subpath;
  if (saved.packageName !== next.packageName) return false;
  if (next.kind === "zip") return saved.sourceType === "zip";
  if (typeof saved.source !== "string" || saved.sourceType || saved.ref) return false;
  try { return new URL(saved.source).origin === new URL(next.registry).origin; }
  catch { return false; }
}

export function legacyGithubKey(root: string, origin: Repository): string | undefined {
  const suffix = origin.subpath ? "-" + origin.subpath.replace(/[^a-zA-Z0-9._-]/g, "-") : "";
  const key = `github-${origin.owner}-${origin.repo}${suffix}`;
  if (key.length > 160 || key.includes("..") || !/^[a-zA-Z0-9._-]+$/.test(key)) return;
  // Only reuse an existing old-style directory for this exact package.
  const directory = path.join(root, key);
  return belongsTo(directory, origin) ? path.basename(fs.realpathSync(directory)) : undefined;
}

export function assertInstallDestination(directory: string, origin: Origin, previous: PluginRecordView[]) {
  for (const record of previous) {
    const prior = record.source.origin;
    if ((prior && location(prior) !== location(origin)) ||
        record.manifest.metadata.managed === false ||
        (record.manifest.metadata.sourceType && record.manifest.metadata.sourceType !== origin.kind)) {
      throw new Error("已登记的插件来源不同，请先核实原插件，不可直接覆盖");
    }
  }
  if (fs.existsSync(directory) && !belongsTo(directory, origin)) {
    throw new Error("安装目录已被占用，无法核对原包来源，已保留原目录");
  }
}

export function assertOriginReceipt(directory: string, origin: Origin) {
  const saved = receipt(directory);
  if (!saved || saved.scriptsExecuted !== false || !isDeepStrictEqual(saved.origin, origin) ||
      saved.integrity !== origin.integrity || saved.packageName !== origin.packageName ||
      (origin.kind === "github" && (saved.ref !== origin.ref || saved.subpath !== origin.subpath ||
        typeof saved.source !== "string" || saved.source.toLowerCase() !== `https://github.com/${origin.owner}/${origin.repo}`)) ||
      saved.version !== (origin.version ?? (origin.kind === "github" ? origin.ref : undefined))) {
    throw new Error("插件安装记录已变化，请重新核对并安装");
  }
}
