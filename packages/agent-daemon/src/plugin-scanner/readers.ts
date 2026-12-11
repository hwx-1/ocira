import type { Dirent } from "node:fs";
import path from "node:path";
import {
  ScanAbortedError,
  ScanFileTooLargeError,
  ScanPathEscapeError,
  errorCode,
  errorMessage,
  isMissingError,
  type ReadTextResult,
  type ScanRoot
} from "./safe-io.js";
import { safeParserSummary, type ScanDiagnostics } from "./diagnostics.js";
import type { ScanIo } from "./safe-io.js";

export interface ReaderContext {
  io: ScanIo;
  diagnostics: ScanDiagnostics;
  yieldEvery?: number;
}

function diagnosticCode(error: unknown): string {
  if (error instanceof ScanFileTooLargeError) return "FILE_TOO_LARGE";
  if (error instanceof ScanPathEscapeError) return "PATH_ESCAPE";
  const code = errorCode(error);
  if (code === "EACCES" || code === "EPERM") return "PERMISSION_DENIED";
  if (code === "ENOENT" || code === "ENOTDIR") return "FILE_GONE";
  if (code === "ELOOP") return "SYMLINK_LOOP";
  return "UNREADABLE_FILE";
}

function hintFor(code: string): string | undefined {
  switch (code) {
    case "FILE_TOO_LARGE":
      return "仅扫描不超过 1 MiB 的清单、配置和 Markdown；请精简文件后重试。";
    case "PERMISSION_DENIED":
      return "检查该文件或目录的读取权限，或移除不可读的扫描路径。";
    case "PATH_ESCAPE":
      return "扫描不跟随指向根目录之外的符号链接；请将目标放入明确扫描根。";
    case "INVALID_JSON":
      return "修正 JSON 语法后重新扫描；其他来源仍会继续扫描。";
    case "INVALID_FRONTMATTER":
      return "检查 Markdown 顶部 YAML frontmatter 的缩进、引号和分隔符。";
    default:
      return "确认路径仍存在且当前用户可读，然后重新扫描。";
  }
}

export function reportReadError(
  ctx: ReaderContext,
  filePath: string,
  error: unknown,
  pluginId?: string
): void {
  if (error instanceof ScanAbortedError) throw error;
  if (isMissingError(error)) return;
  const code = diagnosticCode(error);
  ctx.diagnostics.report({
    code,
    severity: code === "FILE_GONE" ? "info" : "error",
    path: filePath,
    message: `无法读取 ${path.basename(filePath)}: ${errorMessage(error)}`,
    hint: hintFor(code),
    ...(pluginId ? { pluginId } : {})
  });
}

export async function readText(
  ctx: ReaderContext,
  root: ScanRoot,
  filePath: string,
  options: { prefixBytes?: number; pluginId?: string } = {}
): Promise<ReadTextResult | undefined> {
  try {
    return await ctx.io.readText(root, filePath, { prefixBytes: options.prefixBytes });
  } catch (error) {
    reportReadError(ctx, filePath, error, options.pluginId);
    return undefined;
  }
}

export interface JsonFileResult {
  value: unknown;
  raw: string;
  size: number;
}

export async function readJson(
  ctx: ReaderContext,
  root: ScanRoot,
  filePath: string,
  options: { optional?: boolean; pluginId?: string } = {}
): Promise<JsonFileResult | undefined> {
  const result = await readText(ctx, root, filePath, { pluginId: options.pluginId });
  if (!result) return undefined;
  try {
    const value = JSON.parse(result.text) as unknown;
    return { value, raw: result.text, size: result.size };
  } catch (error) {
    ctx.diagnostics.report({
      code: "INVALID_JSON",
      path: filePath,
      message: `JSON 解析失败: ${safeParserSummary(error)}`,
      hint: hintFor("INVALID_JSON"),
      ...(options.pluginId ? { pluginId: options.pluginId } : {})
    });
    return undefined;
  }
}

export async function listDirectory(
  ctx: ReaderContext,
  root: ScanRoot,
  directory: string
): Promise<Dirent[]> {
  try {
    await ctx.io.tick(ctx.yieldEvery);
    return await ctx.io.list(root, directory);
  } catch (error) {
    if (error instanceof ScanAbortedError) throw error;
    if (isMissingError(error)) return [];
    reportReadError(ctx, directory, error);
    return [];
  }
}

export function isDirectoryEntry(entry: Dirent): boolean {
  return entry.isDirectory() && !entry.isSymbolicLink();
}

export function isFileEntry(entry: Dirent): boolean {
  return entry.isFile() && !entry.isSymbolicLink();
}
