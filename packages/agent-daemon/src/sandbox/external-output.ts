import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

/** Full access can address a regular file explicitly, without turning a parent
 * directory into a workspace root or traversing user-controlled aliases. */
export function fullAccessFileTarget(raw: string, protectedRoots: readonly string[]): ExternalOutput | undefined {
  if (!path.isAbsolute(raw) || raw.length > 1024 || /[\x00-\x1f\x7f]/u.test(raw)) return;
  const parsed = path.parse(raw);
  const parts = raw.slice(parsed.root.length).split(process.platform === "win32" ? /[\\/]/ : "/");
  if (!parts.length || parts.some(part => !part || part.startsWith(".") || part.endsWith(".") ||
      part.trim() !== part || /[<>:"\\|?*]/u.test(part) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return;
  const normalized = path.resolve(raw);
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(normalized)) return;
  const inside = (root: string, target: string) => {
    const tail = path.relative(root, target);
    return tail === "" || !path.isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + path.sep);
  };
  const systemTemps = process.platform === "win32" ? [] : ["/tmp"];
  if (process.platform === "darwin") {
    systemTemps.push("/private/tmp");
    if (os.tmpdir().startsWith("/var/folders/")) systemTemps.push("/private" + os.tmpdir());
  }
  const roots = [...systemTemps, os.tmpdir(), os.homedir()];
  for (const nominal of roots.map(dir => path.resolve(dir))) {
    if (nominal === path.parse(nominal).root || nominal === normalized || !inside(nominal, normalized)) continue;
    try {
      const root = fs.realpathSync(nominal);
      if (root !== nominal && !(process.platform === "darwin" &&
          (nominal === "/tmp" && root === "/private/tmp" ||
           nominal.startsWith("/var/folders/") && root === "/private" + nominal))) return;
      const target = path.join(root, path.relative(nominal, normalized));
      if (protectedRoots.some(dir => {
        const protectedRoot = path.resolve(dir);
        try { return inside(fs.realpathSync(protectedRoot), target) || inside(protectedRoot, target); }
        catch { return inside(protectedRoot, target); }
      })) return;
      checkWriteTarget(root, target);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) return;
      return { root, target };
    } catch { return; }
  }
}
