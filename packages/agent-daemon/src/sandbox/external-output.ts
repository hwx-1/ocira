import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tryResolveRealPath } from "./real-path.js";
import { checkWriteTarget } from "./write-scope.js";

export type ExternalOutput = { root: string; target: string };

/** A one-shot export is not a new workspace root. Resolve only trusted OS
 * output directories, never filesystem roots or model-supplied base paths. */
export function externalOutputTarget(raw: string): ExternalOutput | undefined {
  if (!path.isAbsolute(raw) || raw.length > 1024 || /[\x00-\x1f\x7f]/u.test(raw)) return;
  const pieces = raw.split(process.platform === "win32" ? /[\\/]/ : "/");
  if (pieces.some(part => part === "." || part === "..")) return;
  const systemTemp = [...(process.platform === "win32" ? [] : ["/tmp"]),
    ...(process.platform === "darwin" ? ["/private/tmp"] : [])];
  const candidates = [...systemTemp, os.tmpdir(),
    ...["Desktop", "Documents", "Downloads"].map(name => path.join(os.homedir(), name))];
  for (const candidate of candidates) {
    const nominal = path.resolve(candidate);
    const rel = path.relative(nominal, raw);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    if (parts.some(part => !part || part.startsWith(".") || part.endsWith(".") || part.trim() !== part ||
        /[<>:"\\|?*]/u.test(part) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return;
    try {
      const root = fs.realpathSync(nominal);
      if (!fs.statSync(root).isDirectory() || root === path.parse(root).root) return;
      // OS temporary directories may be platform aliases (/tmp on macOS).
      // User folders must not redirect elsewhere.
      if (root !== nominal && !(process.platform === "darwin" &&
          (nominal === "/tmp" && root === "/private/tmp" ||
           candidate === os.tmpdir() && nominal.startsWith("/var/folders/") && root === "/private" + nominal))) return;
      const target = path.join(root, rel);
      const result = { root, target };
      checkExternalOutput(result);
      return result;
    } catch { return; }
  }
}

export function checkExternalOutput({ root, target }: ExternalOutput): void {
  checkWriteTarget(root, target);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("单次导出不覆盖已有文件");
}

const isRoot = (value: string) => value === path.parse(value).root;
const inside = (root: string, target: string) => {
  const tail = path.relative(root, target);
  return tail === "" || !path.isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + path.sep);
};
// macOS volumes commonly ignore case and Unicode normalization. Fold only
// for exclusions so this cannot grant access to another root.
const protectedName = (value: string) => process.platform === "darwin" ? value.normalize("NFC").toLowerCase() : value;
const hostilePart = (part: string) => !part || part.endsWith(".") || part.trim() !== part ||
  /[<>:"\\|?*]/u.test(part) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part);

// 仅展开系统临时目录的已知别名。先对目标 realpath 会丢掉调用方传入的
// 软链接，让后续 checkWriteTarget 无法识别重定向。
function nativePath(raw: string): string {
  const absolute = path.resolve(raw);
  return process.platform === "darwin" && /^\/(?:tmp|var\/folders)(?:\/|$)/.test(absolute)
    ? "/private" + absolute : absolute;
}

/** A named regular file, never a new workspace root or a directory grant. */
export function fullAccessFileTarget(
  raw: string,
  config: { homeDir: string; dbPath: string; expertsDir: string },
  kind: "file" | "asset" = "file"
): ExternalOutput | undefined {
  if (!path.isAbsolute(raw) || raw.length > 1024 || /[\x00-\x1f\x7f]/u.test(raw)) return;
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(raw)) return;
  const parts = raw.slice(path.parse(raw).root.length).split(process.platform === "win32" ? /[\\/]/ : "/");
  if (parts.some(hostilePart)) return; // Reject "." and ".." before path.resolve folds them.

  const target = nativePath(raw);
  const home = nativePath(config.homeDir);
  let root: string | undefined;
  if (kind === "file" && target === path.join(home, "settings.json")) {
    // Only this exact file is addressable, including when MYAGENT_HOME is hidden.
    root = home;
  } else {
    if (parts.some(part => part.startsWith("."))) return;
    const protectedRoots = [home, path.dirname(config.dbPath), config.expertsDir];
    const name = protectedName(target);
    if (protectedRoots.some(dir => {
      const nominal = nativePath(dir);
      return inside(protectedName(nominal), name) ||
        inside(protectedName(tryResolveRealPath(process.cwd(), dir) ?? nominal), name);
    })) return;
    const roots = [...(process.platform === "win32" ? [] : ["/tmp"]), os.tmpdir(), os.homedir()];
    root = roots.map(nativePath).find(dir => !isRoot(dir) && dir !== target && inside(dir, target));
  }
  if (!root || isRoot(root)) return;
  try {
    checkWriteTarget(root, target);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return;
    return { root, target };
  } catch { return; }
}
