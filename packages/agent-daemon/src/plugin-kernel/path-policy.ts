import fs from "node:fs";
import path from "node:path";
import { isLexicalPathWithinRoot } from "@myagent/protocol-sdk/plugin-kernel";

/** 沙箱扩展的只读路径探针：realpath 后必须仍位于某个工作区根内。 */
export function isPathInsideAllowedRoots(filePath: string, roots: string[]): boolean {
  if (!filePath || roots.length === 0) return false;
  const candidate = (() => {
    try { return fs.realpathSync(filePath); } catch { return path.resolve(filePath); }
  })();
  return roots.some((root) => {
    try {
      return isLexicalPathWithinRoot(fs.realpathSync(root), candidate);
    } catch {
      return false;
    }
  });
}
