import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsReadBatchParamsSchema, type FsReadBatchResult, type FsEntry, type FsReadResult } from "@myagent/protocol-sdk";
import { looksBinary, readBoundedFile, READ_LIMIT } from "./file-reader.js";
import { resolveAssetMime } from "./generated-assets.js";

/**
 * 用户级本地文件操作（桌面端「文件」视图的真实读写链路）。
 * 与 Agent 沙箱工具不同：这里由用户在 UI 显式发起（删除/覆盖在 UI 二次确认），
 * 但仍保留路径安全护栏：拒绝系统核心目录、防软链接逃逸、读写大小封顶。
 */

const WRITE_LIMIT = 5 * 1024 * 1024; // 5MB 写入上限
/** 预览（data URL）读取上限：与素材落盘上限保持一致 */
const DATA_URL_LIMIT = 8 * 1024 * 1024;
const LIST_LIMIT = 2000;

const DENIED_PREFIXES = [
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/var",
  "/dev",
  "/proc",
  "/private/var",
  "/private/etc",
  "/Library",
  "C:\\Windows",
  "C:\\Program Files"
];

function checkSystemDirectory(resolved: string) {
  for (const prefix of DENIED_PREFIXES) {
    if (resolved === prefix || resolved.startsWith(prefix + path.sep)) {
      throw new Error(`[Security] 拒绝操作系统核心目录: ${resolved}`);
    }
  }
}

/** 解析为真实绝对路径（防软链接逃逸），并拒绝系统核心目录 */
export function resolveUserPath(target: string): string {
  const raw = String(target || "").trim();
  if (!raw) throw new Error("路径不能为空");
  if (!path.isAbsolute(raw)) throw new Error(`必须使用绝对路径: ${raw}`);
  const resolved = path.resolve(raw);
  checkSystemDirectory(resolved);
  //  deepest existing ancestor realpath，拼回剩余路径，挡 symlink 逃逸
  let existing = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(existing)) {
    tail.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (!fs.existsSync(existing)) throw new Error(`路径的已存在祖先不可访问: ${resolved}`);
  return path.join(fs.realpathSync(existing), ...tail);
}

export function listDir(target: string, showHidden = false): FsEntry[] {
  const dir = resolveUserPath(target);
  const st = fs.statSync(dir);
  if (!st.isDirectory()) throw new Error(`不是目录: ${dir}`);
  const names = fs.readdirSync(dir, { withFileTypes: true });
  const entries: FsEntry[] = [];
  for (const item of names) {
    const { name } = item;
    if (!showHidden && name.startsWith(".")) continue;
    const full = path.join(dir, name);
    try {
      const s = fs.statSync(full);
      entries.push({ name, path: full, isDir: s.isDirectory(), ...(item.isSymbolicLink() && { isSymlink: true }), size: s.size, mtime: s.mtimeMs });
    } catch {
      // 权限不足等条目跳过，不阻断整个目录
    }
    if (entries.length >= LIST_LIMIT) break;
  }
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  return entries;
}

/** Explicit desktop selections only. Agent reads use the task's sandbox instead. */
export async function readBatch(params: unknown): Promise<FsReadBatchResult> {
  const { paths } = FsReadBatchParamsSchema.parse(params);
  return Promise.all(paths.map(async (target) => {
    try {
      const file = resolveUserPath(target);
      // Apply the same system-directory exclusions to the link destination.
      checkSystemDirectory(file);
      return await readBoundedFile(file);
    } catch (error) {
      return { path: target, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

export function readFile(target: string, options: { encoding?: "base64" } = {}): FsReadResult {
  const file = resolveUserPath(target);
  const st = fs.statSync(file);
  if (st.isDirectory()) throw new Error(`是目录而非文件: ${file}`);
  if (options.encoding === "base64") {
    // 图片预览：把文件读成 data URL（大小与素材落盘上限一致，避免把超大文件塞进消息流）
    if (st.size > DATA_URL_LIMIT) {
      throw new Error(`文件超过预览上限 ${DATA_URL_LIMIT / 1024 / 1024}MB: ${file}`);
    }
    const buf = fs.readFileSync(file);
    const mimeType = resolveAssetMime(buf, undefined, path.basename(file));
    return {
      path: file,
      content: "",
      size: st.size,
      mtime: st.mtimeMs,
      truncated: false,
      binary: true,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`
    };
  }
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(Math.min(st.size, 8192));
    fs.readSync(fd, head, 0, head.length, 0);
    if (looksBinary(head)) {
      return { path: file, content: "", size: st.size, mtime: st.mtimeMs, truncated: false, binary: true };
    }
    const readSize = Math.min(st.size, READ_LIMIT);
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, 0);
    return {
      path: file,
      content: buf.toString("utf8"),
      size: st.size,
      mtime: st.mtimeMs,
      truncated: st.size > READ_LIMIT,
      binary: false
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** 原子写入：同目录临时文件 + rename，避免写一半损坏原文件 */
export function writeFile(target: string, content: string, createParents = false): { path: string; bytes: number; mtime: number } {
  const file = resolveUserPath(target);
  const buf = Buffer.from(String(content ?? ""), "utf8");
  if (buf.length > WRITE_LIMIT) throw new Error(`内容超过写入上限 ${WRITE_LIMIT / 1024 / 1024}MB`);
  const parent = path.dirname(file);
  if (!fs.existsSync(parent)) {
    if (!createParents) throw new Error(`父目录不存在: ${parent}（可勾选自动创建）`);
    fs.mkdirSync(parent, { recursive: true });
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) throw new Error(`目标是目录: ${file}`);
  const tmp = path.join(parent, `.myagent-write-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmp, buf);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  const st = fs.statSync(file);
  return { path: file, bytes: buf.length, mtime: st.mtimeMs };
}

export function createEntry(target: string, kind: "file" | "dir"): FsEntry {
  const full = resolveUserPath(target);
  if (fs.existsSync(full)) throw new Error(`已存在: ${full}`);
  if (kind === "dir") {
    fs.mkdirSync(full, { recursive: true });
  } else {
    const parent = path.dirname(full);
    if (!fs.existsSync(parent)) throw new Error(`父目录不存在: ${parent}`);
    fs.writeFileSync(full, "");
  }
  const st = fs.statSync(full);
  return { name: path.basename(full), path: full, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs };
}

export function renameEntry(target: string, newPath: string): { path: string; newPath: string } {
  const from = resolveUserPath(target);
  const to = resolveUserPath(newPath);
  if (!fs.existsSync(from)) throw new Error(`不存在: ${from}`);
  if (fs.existsSync(to)) throw new Error(`目标已存在: ${to}`);
  fs.renameSync(from, to);
  return { path: from, newPath: to };
}

export function deleteEntry(target: string, recursive = false): { deleted: boolean; path: string } {
  const full = resolveUserPath(target);
  if (!fs.existsSync(full)) throw new Error(`不存在: ${full}`);
  const st = fs.statSync(full);
  if (st.isDirectory()) {
    if (!recursive && fs.readdirSync(full).length > 0) throw new Error("目录非空：需显式 recursive 才能递归删除");
    fs.rmSync(full, { recursive: true, force: true });
  } else {
    fs.unlinkSync(full);
  }
  return { deleted: true, path: full };
}

/**
 * 用外部应用打开本机文件（设置页「文件默认打开方式」）：
 * 由用户在 UI 显式发起，不给模型当工具用；app 留空则交给系统默认程序。
 */
export function openExternal(target: string, app?: string): { opened: boolean; path: string; app: string } {
  const full = resolveUserPath(target);
  if (!fs.existsSync(full)) throw new Error(`不存在: ${full}`);
  const wanted = String(app ?? "").trim();
  const platform = os.platform();
  const [cmd, args] =
    platform === "darwin"
      ? ["open", wanted ? ["-a", wanted, full] : [full]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", full]]
        : ["xdg-open", [full]];
  const res = spawnSync(cmd, args as string[], { stdio: "ignore" });
  if (res.error) throw new Error(`拉起外部应用失败: ${String(res.error.message ?? res.error)}`);
  if (res.status !== 0) throw new Error(`外部应用退出码 ${res.status}（${wanted || "系统默认程序"}）`);
  return { opened: true, path: full, app: wanted || "system" };
}
