import fs from "node:fs";
import path from "node:path";
import type { PluginPermissionRequest } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonConfig } from "../config.js";
import {
  collectSensitiveReadPaths, DEFAULT_PROTECTED_SUBPATH_NAMES, isPathInside, realpathOrResolve
} from "../sandbox/protected-subpaths.js";
import type { CapabilityContext } from "./broker.js";

function denied(message: string): never {
  throw new Error("PATH_ESCAPE: " + message);
}

/** Resolve the deepest existing ancestor. A dangling link must fail even for a new file. */
function canonical(file: string): string {
  let ancestor = file;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) denied("无法解析授权目录");
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), path.relative(ancestor, file));
}

function boundary(value: string, ctx: CapabilityContext) {
  const match = /^\$\{(plugin|workspace)\}(?:\/(.*))?$/.exec(value);
  const base = match?.[1] === "plugin" ? ctx.pluginRoot : ctx.projectRoots?.[0];
  if (match && !base) denied("清单引用了不存在的代码或项目目录");
  if (!match && !path.isAbsolute(value)) denied("文件权限须使用绝对路径或明确的根变量");
  const lexical = match ? path.resolve(base!, match[2] ?? "") : path.resolve(value);
  const real = canonical(lexical);
  if (real === path.parse(real).root) denied("禁止授权整个磁盘");
  if (match && (!isPathInside(base!, lexical) || !isPathInside(canonical(base!), real))) {
    denied("声明目录超出变量指定的根目录");
  }
  return { lexical, real };
}

/** Check manifest, narrower user grant and host exclusions on every operation, after approval. */
export function resolvePluginFile(ctx: CapabilityContext, grant: PluginPermissionRequest, requested: string, writing: boolean) {
  if (!requested || requested.includes("\0")) throw new Error("非法文件路径");
  const manifest = ctx.manifest.permissions.find(p => p.permission === grant.permission);
  const declared = manifest?.paths?.map(p => boundary(p, ctx));
  const granted = grant.paths?.map(p => boundary(p, ctx));
  if (!declared?.length || !granted?.length) denied("文件权限没有授权目录");
  const candidate = path.resolve(granted[0].lexical, requested);
  const real = canonical(candidate);
  for (const roots of [declared, granted]) {
    if (!roots.some(root => isPathInside(root.lexical, candidate) && isPathInside(root.real, real))) {
      denied("路径超出清单或授权根");
    }
  }
  const sensitive = collectSensitiveReadPaths({ workspaceRoots: [] });
  const db = realpathOrResolve(daemonConfig.dbPath);
  const engine = realpathOrResolve(daemonConfig.homeDir);
  const plugin = ctx.pluginRoot && realpathOrResolve(ctx.pluginRoot);
  if (sensitive.some(root => isPathInside(root, real)) || real === db || real.startsWith(db + "-") ||
    (isPathInside(engine, real) && !(plugin && plugin !== engine && isPathInside(plugin, real) && !writing))) {
    denied("宿主数据和本机凭据受保护");
  }
  if (writing && ((plugin && isPathInside(plugin, real)) ||
    real.split(path.sep).some(part => DEFAULT_PROTECTED_SUBPATH_NAMES.some(name => name === part.toLowerCase())))) {
    denied("插件代码和工作区控制目录不可写");
  }
  const stat = fs.lstatSync(real, { throwIfNoEntry: false });
  if (!writing && !stat) throw new Error("文件不存在");
  if (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) denied("禁止设备文件和多重硬链接");
  return real;
}
