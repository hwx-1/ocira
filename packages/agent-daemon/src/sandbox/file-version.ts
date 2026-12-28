import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";
import { checkWriteTarget } from "./write-scope.js";

export function contentVersion(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function fileKey(root: string, name: string) {
  return contentVersion(JSON.stringify([root, name.split(path.sep).join("/")]));
}

// Never load or render an SVG to check it. Require one well-formed svg document.
export function validSvg(content: string): boolean {
  let svg = false;
  let root = false;
  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag", tag => {
    if (root) return;
    root = true;
    svg = tag.local === "svg" && (!tag.uri || tag.uri === "http://www.w3.org/2000/svg");
  });
  try {
    parser.write(content).close();
    return svg;
  } catch { return false; }
}

export function fingerprint(root: string, name: string, verify = false) {
  const target = path.join(root, name);
  checkWriteTarget(root, target);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("交付目标不是普通文件");
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (stat.ino !== opened.ino || stat.dev !== opened.dev || opened.nlink !== 1) throw new Error("文件在检查时发生变化");
    if (verify && !opened.size) return null;
    const hash = createHash("sha256");
    if (verify && /\.svg$/i.test(name)) {
      if (opened.size > 16 * 1024 * 1024) return null;
      const bytes = fs.readFileSync(fd);
      if (!validSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes))) return null;
      return hash.update(bytes).digest("hex");
    }
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let remaining = opened.size; remaining > 0;) {
      const count = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!count) throw new Error("读取文件时内容已变化");
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
