import fs from "node:fs";

export const READ_LIMIT = 2 * 1024 * 1024;

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) suspicious++;
  }
  return n > 0 && suspicious / n > 0.1;
}

/**
 * Callers authorize and canonicalize the path before entering this function.
 * Pin the checked file across async I/O and never allocate beyond the preview limit.
 */
export async function withPinnedFile<T>(file: string, signal: AbortSignal | undefined,
  read: (handle: fs.promises.FileHandle, stat: fs.Stats) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const before = fs.lstatSync(file);
  if (!before.isFile()) throw new Error("只能读取普通文件");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.promises.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || fs.realpathSync(file) !== file) {
      throw new Error("文件路径已变化，请重新读取");
    }
    signal?.throwIfAborted();
    const result = await read(handle, stat);
    signal?.throwIfAborted();
    return result;
  } finally {
    await handle.close();
  }
}

/** Fill exactly one bounded block, including short reads from network filesystems. */
export async function readFileBlock(handle: fs.promises.FileHandle, buffer: Buffer, position: number, signal?: AbortSignal) {
  let offset = 0;
  while (offset < buffer.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new Error("文件长度已变化，请重新读取");
    offset += bytesRead;
  }
  signal?.throwIfAborted();
  return buffer;
}

export function readBoundedFile(file: string, signal?: AbortSignal) {
  return withPinnedFile(file, signal, async (handle, stat) => {
    const buf = await readFileBlock(handle, Buffer.allocUnsafe(Math.min(stat.size, READ_LIMIT)), 0, signal);
    const binary = looksBinary(buf);
    return {
      path: file, size: stat.size, mtime: stat.mtimeMs, binary,
      truncated: !binary && stat.size > READ_LIMIT,
      content: binary ? "" : buf.toString("utf8")
    };
  });
}
