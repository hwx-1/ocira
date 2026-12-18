import fs from "node:fs";
import path from "node:path";

/**
 * 统一路径归一化：把相对路径、`..`、软链接与平台别名（如 macOS 的 /tmp → /private/tmp）
 * 折叠成真实绝对路径。找到最深的已存在祖先目录，realpath 解析其真实位置后拼回剩余路径，
 * 这样尚不存在的目标也能被归一化（用于越界判定与写入前校验）。
 */
export function resolveRealPath(base: string, targetPath: string): string {
  const resolved = path.resolve(base, targetPath);
  let existing = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(existing)) {
    tail.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...tail);
}

/** 归一化失败（权限、断链等）时返回 undefined，由调用方决定拒绝或抛错。 */
export function tryResolveRealPath(base: string, targetPath: string): string | undefined {
  try {
    return resolveRealPath(base, targetPath);
  } catch {
    return undefined;
  }
}
