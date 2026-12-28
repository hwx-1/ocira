import { maxSatisfying, satisfies, valid, validRange } from "semver";
import type { NodePackage } from "./npm-tree.js";
import type { NpmVersionMetadata } from "./npm.js";

export interface RegistryDocument {
  "dist-tags"?: Record<string, string>;
  versions: Record<string, NpmVersionMetadata>;
}

export interface Requirement {
  /** Name used by require/import in the consuming package. */
  slot: string;
  /** Registry identity is different for an npm: alias. */
  name: string;
  range: string;
  peer: boolean;
}

export function checkName(name: string) {
  if (typeof name !== "string" || name.length > 214 ||
      !/^(?:@[a-zA-Z0-9_-][\w.-]*\/)?[a-zA-Z0-9_-][\w.-]*$/.test(name) ||
      name.split("/").some(p => p.endsWith(".") || p.toLowerCase() === "node_modules")) throw new Error("非法 npm 包名");
}

function requirement(slot: string, raw: unknown, peer: boolean): Requirement {
  checkName(slot);
  if (typeof raw !== "string" || raw.length > 512) throw new Error(`不支持的 npm 依赖来源 ${slot}`);
  let name = slot, range = raw.trim();
  if (range.startsWith("npm:")) {
    const target = range.slice(4);
    const at = target.lastIndexOf("@");
    name = at > 0 ? target.slice(0, at) : target;
    range = at > 0 ? target.slice(at + 1).trim() : "*";
    checkName(name);
  }
  // Reject git, URLs, workspace/file dependencies, commands and recursive aliases
  // before looking up any registry metadata.
  if (range.length > 256 || (!validRange(range) && !/^[a-z][\w.-]{0,63}$/i.test(range))) {
    throw new Error(`不支持的 npm 依赖来源 ${slot}`);
  }
  return { slot, name, range, peer };
}

export function requirements(pkg: NodePackage): Requirement[] {
  const direct = pkg.dependencies ?? {};
  const peers = pkg.peerDependencies ?? {};
  const optional = pkg.optionalDependencies ?? {};
  for (const field of [direct, peers, optional]) {
    if (typeof field !== "object" || Array.isArray(field)) throw new Error("npm 依赖声明无效");
    if (Object.keys(field).length > 2000) throw new Error("npm 依赖声明过多");
  }
  const result: Requirement[] = [];
  for (const [name, range] of Object.entries(direct)) {
    if (!Object.hasOwn(optional, name)) result.push(requirement(name, range, false));
  }
  for (const [name, range] of Object.entries(peers)) {
    if (!Object.hasOwn(direct, name) && !Object.hasOwn(optional, name) && !pkg.peerDependenciesMeta?.[name]?.optional) {
      result.push(requirement(name, range, true));
    }
  }
  return result;
}

export function selectVersion(doc: RegistryDocument, name: string, range: string) {
  const versions = doc?.versions ?? {};
  const tags = doc?.["dist-tags"] ?? {};
  const selected = Object.hasOwn(versions, range) ? range :
    Object.hasOwn(tags, range) ? tags[range] :
      validRange(range) ? maxSatisfying(Object.keys(versions), range) : null;
  if (typeof selected !== "string" || !valid(selected) || !Object.hasOwn(versions, selected)) {
    throw new Error(`未找到兼容的 npm 版本 ${name}@${range}`);
  }
  const meta = versions[selected];
  if (meta?.name !== name || meta?.version !== selected) throw new Error("registry 返回的包名或版本不匹配");
  return meta;
}

export function accepts(need: Requirement, occupied: Pick<NodePackage, "name" | "version">, selected: NpmVersionMetadata) {
  return occupied.name === need.name && (occupied.version === selected.version || satisfies(occupied.version, need.range));
}

function matchesTarget(rules: string[] | string | undefined, actual: string) {
  if (rules === undefined) return true;
  const list = typeof rules === "string" ? [rules] : rules;
  if (!Array.isArray(list) || list.some(v => typeof v !== "string")) return false;
  return !list.includes("!" + actual) && (
    !list.some(v => !v.startsWith("!")) || list.includes(actual) || list.includes("any")
  );
}

export function assertTarget(pkg: NodePackage, nodeVersion?: string) {
  if (!matchesTarget(pkg.os, process.platform) || !matchesTarget(pkg.cpu, process.arch)) {
    throw new Error(`${pkg.name}@${pkg.version} 不支持此系统或架构（${process.platform}/${process.arch}）`);
  }
  const engine = pkg.engines?.node;
  if (nodeVersion && typeof engine === "string" && validRange(engine) && !satisfies(nodeVersion, engine)) {
    throw new Error(`${pkg.name}@${pkg.version} 要求 Node.js ${engine}，当前隔离执行器为 ${nodeVersion}`);
  }
}
