import fs from "node:fs";
import path from "node:path";
import type { AgentSpec } from "./types.js";
import { HOME, IS_WIN, isExecutableFile } from "./platform.js";

/** PATH 之外补充扫描的通用 bin 目录（npm/nvm/volta/bun/pnpm/homebrew 等安装形态） */
export function commonBinDirs(): string[] {
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(HOME, ".local", "bin"),
    path.join(HOME, ".bun", "bin"),
    path.join(HOME, ".volta", "bin"),
    path.join(HOME, ".npm-global", "bin"),
    path.join(HOME, "Library", "pnpm"),
    path.join(HOME, ".local", "share", "pnpm")
  ];
  if (IS_WIN) {
    dirs.push(path.join(process.env.APPDATA || "", "npm"));
    dirs.push(path.join(process.env.LOCALAPPDATA || "", "Programs"));
  }
  const nvmRoot = path.join(HOME, ".nvm", "versions", "node");
  if (fs.existsSync(nvmRoot)) {
    for (const ver of safeReaddir(nvmRoot)) {
      dirs.push(path.join(nvmRoot, ver, "bin"));
    }
  }
  return dirs;
}

export function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function pathExists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 展开路径中的 `*` 通配段（仅单层目录名匹配，结果按版本号降序） */
export function expandGlob(pattern: string): string[] {
  if (!pattern.includes("*")) return isExecutableFile(pattern) ? [pattern] : [];
  const segments = pattern.split(path.sep);
  let candidates = [segments[0] || path.sep];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const next: string[] = [];
    for (const base of candidates) {
      if (seg.includes("*")) {
        const re = new RegExp(`^${seg.split("*").map(escapeRegExp).join(".*")}$`);
        for (const entry of safeReaddir(base)) {
          if (re.test(entry)) next.push(path.join(base, entry));
        }
      } else {
        next.push(path.join(base, seg));
      }
    }
    candidates = next;
    if (candidates.length === 0) return [];
  }
  return candidates
    .filter(isExecutableFile)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findBinary(spec: Pick<AgentSpec, "binName" | "extraLocations">): string | undefined {
  if (!spec.binName) return undefined;
  const exeSuffixes = IS_WIN ? [".exe", ".cmd", ".bat", ""] : [""];
  // 1) PATH 优先（用户当前 shell 的默认选择）
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const suf of exeSuffixes) {
      const p = path.join(dir, spec.binName + suf);
      if (isExecutableFile(p)) return p;
    }
  }
  // 2) 通用 bin 目录
  for (const dir of commonBinDirs()) {
    for (const suf of exeSuffixes) {
      const p = path.join(dir, spec.binName + suf);
      if (isExecutableFile(p)) return p;
    }
  }
  // 3) 专属安装位置（Orca 运行时 / 桌面端内置 / IDE 扩展），取版本最新
  for (const pattern of spec.extraLocations) {
    const hits = expandGlob(IS_WIN ? `${pattern}.exe` : pattern);
    if (hits.length > 0) return hits[0];
    if (IS_WIN) {
      const plain = expandGlob(pattern);
      if (plain.length > 0) return plain[0];
    }
  }
  return undefined;
}

/** GUI 启动时 PATH 可能没有 Node。保留已有命令的优先级，只给 CLI 子进程补一个运行时目录。 */
export function localCliEnv(cliPath: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (IS_WIN || !path.isAbsolute(cliPath)) return env;
  const searchPath = env.PATH ?? "/usr/bin:/bin";
  const dirs = searchPath.split(path.delimiter);
  if (dirs.some(dir => dir && isExecutableFile(path.join(dir, "node")))) return env;

  // npm 在 nvm 下的入口常是指向 lib/node_modules 的软链，node 在入口的同级目录。
  const sibling = path.dirname(cliPath);
  const bin = isExecutableFile(path.join(sibling, "node"))
    ? sibling
    : commonBinDirs().find(dir => isExecutableFile(path.join(dir, "node")));
  if (!bin || bin.includes(path.delimiter)) return env;
  return { ...env, PATH: searchPath ? searchPath + path.delimiter + bin : bin };
}

export function findAppBundle(spec: AgentSpec): string | undefined {
  for (const loc of spec.appLocations || []) {
    if (pathExists(loc)) return loc;
  }
  return undefined;
}
