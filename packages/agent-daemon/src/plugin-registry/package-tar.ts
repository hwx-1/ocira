import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";

const MiB = 1024 * 1024;
interface TarBudget {
  entries: number;
  expanded: number;
}
interface Options {
  source: "npm" | "GitHub";
  budget: TarBudget;
  subpath?: string;
}

function validSegment(part: string) {
  return !!part && part !== "." && part !== ".." && !/[\\\x00-\x1f<>:"|?*]|[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
    && Buffer.byteLength(part) <= 255;
}

export function checkRepositoryPath(subpath?: string) {
  if (subpath && (!subpath.split("/").every(validSegment) || subpath.length > 4096)) {
    throw new Error("非法 GitHub 子目录路径");
  }
}

/** Decode one gzip layer and parse tar records as data. No archive entry may
 * choose an OS path, create a link, restore permissions or run an installer. */
export async function readPackageTar(archive: Buffer, { source, budget, subpath }: Options) {
  checkRepositoryPath(subpath);
  const npm = source === "npm";
  const remaining = 200 * MiB - budget.expanded;
  if (remaining <= 0) throw new Error(source + " 依赖解压总量超限");
  let bytes: Buffer;
  try {
    bytes = gunzipSync(archive, { maxOutputLength: Math.min(remaining, (npm ? 64 : 200) * MiB) });
  } catch (cause) {
    throw new Error(source + " 压缩包损坏或解压总量超限", { cause });
  }
  budget.expanded += bytes.length;
  // tar's parser otherwise auto-detects a second layer and expands it without a cap.
  if (bytes.length >= 4 && (bytes.readUInt16BE(0) === 0x1f8b || bytes.readUInt32BE(0) === 0x28b52ffd)) {
    throw new Error(source + " 不支持嵌套压缩");
  }
  if (bytes.length < 512 || bytes.length % 512) throw new Error(source + " 压缩包格式异常");
  const files = new Map<string, Buffer>();
  const paths = new Set<string>();
  const prefix = subpath ? subpath + "/" : "";
  let wrapper: string | undefined;
  let selected = !prefix;
  await new Promise<void>((resolve, reject) => {
    function count() {
      if (++budget.entries > (npm ? 18000 : 10000)) throw new Error(source + " 压缩包文件数量超限");
    }
    const parser = new Parser({ strict: true, brotli: false, zstd: false, onReadEntry(entry) {
      count();
      // macOS tar can add AppleDouble records outside the common wrapper.
      if (entry.type === "File" && path.posix.basename(entry.path).startsWith("._")) return entry.resume();
      const parts = entry.path.replace(/\/$/, "").split("/");
      if (entry.path.length > 4096 || !parts.every(validSegment)) throw new Error(source + " 压缩包包含不安全路径");
      const head = parts.shift()!;
      wrapper ??= head;
      if (head !== wrapper) throw new Error(source + " 压缩包必须只有一个顶层目录");
      const name = parts.join("/");
      // A monorepo may contain unrelated, untrusted siblings. Never write or
      // follow them. An ancestor of the selection must be a directory.
      if (!name || (prefix && prefix.startsWith(name + "/"))) {
        if (entry.type !== "Directory") throw new Error(source + " 顶层目录或目标子目录无效");
        if (name === subpath) selected = true;
        return entry.resume();
      }
      if (!name.startsWith(prefix)) return entry.resume();
      selected = true;
      if (parts.some(p => /^\.myagent-install\.json$/i.test(p) || (npm && /^node_modules$/i.test(p)))) {
        throw new Error(source + " 压缩包包含保留路径");
      }
      const relative = name.slice(prefix.length);
      const key = relative.normalize("NFC").toLowerCase();
      if (paths.has(key)) throw new Error(source + " 压缩包存在重复路径");
      paths.add(key);
      if (entry.type === "Directory") return entry.resume();
      if (entry.type !== "File" || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 32 * MiB) {
        throw new Error(source + " 压缩包只允许不超过 32 MiB 的普通文件");
      }
      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      entry.on("end", () => {
        const data = Buffer.concat(chunks);
        if (data.length !== entry.size) return reject(new Error(source + " 压缩包文件长度异常"));
        files.set(relative, data);
      });
    } });
    parser.on("meta", count);
    parser.on("ignoredEntry", () => reject(new Error(source + " 压缩包含不支持的条目")));
    parser.on("error", cause => reject(new Error(source + " 压缩包格式异常", { cause })));
    parser.once("end", resolve);
    parser.end(bytes);
  });
  if (!selected) throw new Error("GitHub 仓库中不存在目标子目录");
  return { files, expanded: bytes.length };
}

/** The caller supplies a new, private staging tree on the destination volume. */
export function writePackageFiles(directory: string, files: ReadonlyMap<string, Buffer>, signal?: AbortSignal) {
  for (const [relative, data] of files) {
    signal?.throwIfAborted();
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  }
}
