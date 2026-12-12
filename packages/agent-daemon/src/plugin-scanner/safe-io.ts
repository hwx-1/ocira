import fs from "node:fs/promises";
import path from "node:path";
import { isLexicalPathWithinRoot } from "@myagent/protocol-sdk/plugin-kernel";
import type { PluginFileReadEvent } from "./types.js";

export const MAX_PLUGIN_FILE_BYTES = 1024 * 1024;
export const DEFAULT_FRONTMATTER_BYTES = 64 * 1024;
export const IGNORED_SCAN_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build"]);

export class ScanAbortedError extends Error {
  constructor() {
    super("scan aborted");
    this.name = "ScanAbortedError";
  }
}

export class ScanFileTooLargeError extends Error {
  readonly code = "FILE_TOO_LARGE";
  readonly size: number;
  readonly limit: number;

  constructor(filePath: string, size: number, limit: number) {
    super(`${filePath} is ${size} bytes; limit is ${limit}`);
    this.name = "ScanFileTooLargeError";
    this.size = size;
    this.limit = limit;
  }
}

export class ScanPathEscapeError extends Error {
  readonly code = "PATH_ESCAPE";

  constructor(candidate: string, root: string) {
    super(`path escapes scan root: ${candidate} (root ${root})`);
    this.name = "ScanPathEscapeError";
  }
}

export interface ReadTextOptions {
  /** 只读取开头的 frontmatter 区域；仍先执行 1MB 文件大小检查。 */
  prefixBytes?: number;
}

export interface ReadTextResult {
  text: string;
  path: string;
  size: number;
  bytesRead: number;
}

/** 一个明确授权的文件或目录根。根自身可以是符号链接，内部链接不跟随。 */
export class ScanRoot {
  readonly original: string;
  readonly real: string;
  readonly isDirectory: boolean;

  private constructor(original: string, real: string, isDirectory: boolean) {
    this.original = original;
    this.real = real;
    this.isDirectory = isDirectory;
  }

  static async create(input: string): Promise<ScanRoot> {
    const original = path.resolve(input);
    const stat = await fs.stat(original);
    const real = await fs.realpath(original);
    return new ScanRoot(original, real, stat.isDirectory());
  }

  contains(candidate: string): boolean {
    const resolved = path.resolve(candidate);
    if (this.isDirectory) {
      return isLexicalPathWithinRoot(this.original, resolved)
        || isLexicalPathWithinRoot(this.real, resolved);
    }
    return resolved === this.original || resolved === this.real;
  }

  containsReal(candidate: string): boolean {
    if (this.isDirectory) return isLexicalPathWithinRoot(this.real, candidate);
    return candidate === this.real;
  }
}

export interface ScanIoOptions {
  maxFileBytes: number;
  frontmatterBytes: number;
  signal?: AbortSignal;
  onFileRead?: (event: PluginFileReadEvent) => void;
}

export class ScanIo {
  private operationCount = 0;

  constructor(readonly options: ScanIoOptions) {}

  checkAborted(): void {
    if (this.options.signal?.aborted) throw new ScanAbortedError();
  }

  async tick(yieldEvery = 20): Promise<void> {
    this.checkAborted();
    this.operationCount += 1;
    if (this.operationCount % Math.max(1, yieldEvery) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.checkAborted();
    }
  }

  async root(input: string): Promise<ScanRoot> {
    this.checkAborted();
    return ScanRoot.create(input);
  }

  async list(root: ScanRoot, directory = root.real): Promise<import("node:fs").Dirent[]> {
    this.checkAborted();
    if (!root.contains(directory)) throw new ScanPathEscapeError(directory, root.original);
    const realDirectory = await fs.realpath(directory);
    if (!root.containsReal(realDirectory)) throw new ScanPathEscapeError(realDirectory, root.real);
    const entries = await fs.readdir(realDirectory, { withFileTypes: true });
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  async readText(root: ScanRoot, file: string, options: ReadTextOptions = {}): Promise<ReadTextResult> {
    this.checkAborted();
    if (!root.contains(file)) throw new ScanPathEscapeError(file, root.original);

    const realFile = await fs.realpath(file);
    if (!root.containsReal(realFile)) throw new ScanPathEscapeError(realFile, root.real);

    const handle = await fs.open(realFile, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        const error = new Error(`not a regular file: ${file}`) as NodeJS.ErrnoException;
        error.code = "EISDIR";
        throw error;
      }
      if (stat.size > this.options.maxFileBytes) {
        throw new ScanFileTooLargeError(file, stat.size, this.options.maxFileBytes);
      }

      const prefix = options.prefixBytes;
      const length = prefix === undefined
        ? Number(stat.size)
        : Math.min(Number(stat.size), Math.max(1, Math.min(prefix, this.options.maxFileBytes)));
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        this.checkAborted();
        const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const bytesRead = offset;
      this.options.onFileRead?.({
        path: realFile,
        mode: prefix === undefined ? "whole" : "prefix",
        bytesRequested: length,
        bytesRead,
        fileSize: Number(stat.size)
      });
      this.checkAborted();
      return {
        text: buffer.subarray(0, bytesRead).toString("utf8"),
        path: realFile,
        size: Number(stat.size),
        bytesRead
      };
    } finally {
      await handle.close();
    }
  }
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return String(error).slice(0, 500);
}

export function isMissingError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}
