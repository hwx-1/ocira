import { checkExternalOutput, externalOutputTarget, fullAccessFileTarget, type ExternalOutput } from "./external-output.js";
import { daemonConfig } from "../config.js";
import { engineSettings } from "../system/settings.js";
import { fullAccessAutoApproval, readOnlyWriteDenial } from "./policy.js";
import { resolveRealPath } from "./real-path.js";
import { checkWriteTarget } from "./write-scope.js";
import { workspaceWritePathDenied } from "./workspace-write-path.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTwoFilesPatch } from "diff";
import { tool } from "ai";
import { z } from "zod";
import { MAX_BATCH_FILES } from "@myagent/protocol-sdk";
import { readBoundedFile } from "../system/file-reader.js";
import { withFileLock } from "./file-locks.js";
import { MAX_ASSET_BYTES, resolveAssetMime } from "../system/generated-assets.js";
import type { ApprovalDecision } from "./approvals.js";

type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "fs.writeFile";
  summary: string;
  payload: { filePath: string; policyPath: string; unifiedDiff: string; rootPath?: string; rootName?: string; externalOutput?: true; outputBytes?: number };
}, newTextBytes?: number) => Promise<ApprovalDecision & { onApplied?: () => void }>;

/**
 * 多根工作区：primary = 主目录（终端 cwd / 工作树基准），extra = 附加根
 * （各自独立 Git 仓库，直接访问原目录、无工作树隔离）。
 */
export interface WorkspaceRoots {
  primary: string;
  extra: string[];
  /** Host-authorized source checkout, for file and Git reads only. */
  reference?: string[];
}

interface RootEntry {
  /** realpath 后的绝对路径 */
  path: string;
  name: string;
  role: "primary" | "extra" | "reference";
  unavailable?: true;
}

/** 目录归一化后用于报错展示，失败时回退原值。 */
function realDir(dir: string): string {
  try { return resolveRealPath("/", dir); } catch { return dir; }
}

class UnknownRootError extends Error {}
class UnrecognizedSelectorError extends UnknownRootError {}
class OutsideWorkspacePathError extends Error {
  constructor(targetPath: string) {
    super(`[Security] 拒绝访问工作区之外的路径: ${JSON.stringify(targetPath.slice(0, 512))}`);
  }
}

export interface ResolvedPath {
  root: RootEntry;
  fullPath: string;
}

function toRoots(input: WorkspaceRoots | string): WorkspaceRoots {
  return typeof input === "string" ? { primary: input, extra: [] } : input;
}

/** 归一化根目录列表：realpath、去重，主根永远排第一 */
function listRoots(roots: WorkspaceRoots): RootEntry[] {
  const seen = new Set<string>();
  const entries: RootEntry[] = [];
  const push = (raw: string, role: RootEntry["role"]) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    const absolute = path.resolve(trimmed);
    let real: string;
    try {
      real = fs.realpathSync(absolute);
    } catch {
      if (role === "reference") return;
      // Preserve the slot and name of an offline root. Never promote an extra to primary
      // or silently redirect a duplicate name to a different project.
      entries.push({ path: absolute, name: path.basename(absolute) || absolute, role, unavailable: true });
      return;
    }
    // Reference paths are pinned by the host. Do not follow a replacement symlink.
    if (role === "reference" && real !== absolute) return;
    if (seen.has(real)) return;
    seen.add(real);
    entries.push({ path: real, name: path.basename(real) || real, role });
  };
  push(roots.primary, "primary");
  for (const extra of roots.extra) push(extra, "extra");
  for (const ref of roots.reference ?? []) push(ref, "reference");
  if (entries[0]?.role !== "primary") throw new Error("[Security] 工作区主目录为空");
  return entries;
}

function isInside(root: string, real: string): boolean {
  return real === root || real.startsWith(root + path.sep);
}

/**
 * 模型常把「主目录」写成点路径（"."、"./"）：统一视为缺省主根，
 * 否则这类入参会因为「既不是根名也不是根绝对路径」被误判成未知根目录。
 */
function isPrimarySelector(selector?: string): boolean {
  const trimmed = selector?.trim();
  return !trimmed || /^\.[\\/]*$/.test(trimmed);
}

/**
 * 多根路径解析（逐根校验，不做「任一命中即放行」的宽松合并）：
 * - root 显式给出（根名或绝对路径）→ 只在该根内解析；
 * - root 缺省且为绝对路径 → 取 realpath 前缀匹配最长的根；
 * - root 缺省且为相对路径 → 主目录。
 * 任一根之外的路径一律拒绝。
 */
export function resolveSafePathInRoots(
  roots: WorkspaceRoots | string,
  rootSelector: string | undefined,
  targetPath: string
): ResolvedPath {
  return resolveInRoots(listRoots(toRoots(roots)), rootSelector, targetPath);
}

function resolveInRoots(entries: RootEntry[], rootSelector: string | undefined, targetPath: string): ResolvedPath {
  const rawSelector = rootSelector?.trim();
  const selector = rawSelector && !isPrimarySelector(rawSelector) ? rawSelector : undefined;

  if (selector) {
    const absolute = path.isAbsolute(selector);
    const wanted = absolute && fs.existsSync(selector) ? fs.realpathSync(selector) : selector;
    const matches = entries.filter(e => absolute ? e.path === wanted : e.name === selector);
    if (matches.length > 1) {
      throw new UnknownRootError(`根目录重名: ${selector}，请用绝对路径指定 root: ${matches.map(e => e.path).join("、")}`);
    }
    const [entry] = matches;
    if (!entry) {
      // 把可用根目录一并回给模型：否则模型只会反复猜同一个子目录，白跑若干步
      const available = entries.map((e) => `${e.name}（${e.path}）`).join("、");
      throw new UnrecognizedSelectorError(
        `未知的根目录: ${selector}；可用根目录: ${available}。`
          + ` 用法：root 省略（相对路径落在主根 ${entries[0].name}），或传根名，或传根目录的绝对路径。`
      );
    }
    if (entry.unavailable) throw new UnknownRootError(`根目录不可用: ${entry.path}`);
    const fullPath = resolveRealPath(entry.path, targetPath);
    if (!isInside(entry.path, fullPath)) {
      throw new OutsideWorkspacePathError(targetPath);
    }
    return { root: entry, fullPath };
  }

  if (path.isAbsolute(targetPath)) {
    const real = resolveRealPath(entries[0].path, targetPath);
    const hits = entries.filter((e) => isInside(e.path, real)).sort((a, b) => b.path.length - a.path.length);
    if (hits.length === 0 || hits[0].unavailable) {
      throw new OutsideWorkspacePathError(targetPath);
    }
    return { root: hits[0], fullPath: real };
  }

  const primary = entries[0];
  if (primary.unavailable) throw new UnknownRootError(`主目录不可用: ${primary.path}`);
  const fullPath = resolveRealPath(primary.path, targetPath);
  if (!isInside(primary.path, fullPath)) {
    throw new OutsideWorkspacePathError(targetPath);
  }
  return { root: primary, fullPath };
}

const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules", ".pnpm-store", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__"]);

interface FileEditPatch {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

function applyFileEdits(
  original: string,
  edits: FileEditPatch[]
): { ok: true; nextContent: string; replacements: number } | { ok: false; error: string } {
  if (edits.length === 0) return { ok: false, error: "未提供任何编辑项（请传 oldText/newText 或 edits 数组）" };
  let current = original;
  let totalReplacements = 0;
  for (let idx = 0; idx < edits.length; idx++) {
    const edit = edits[idx];
    if (!edit.oldText) {
      return { ok: false, error: `第 ${idx + 1} 项编辑的 oldText 不能为空；若需新建或整文件覆盖请使用 fs.writeFile` };
    }
    if (edit.oldText === edit.newText) {
      return { ok: false, error: `第 ${idx + 1} 项编辑的 oldText 与 newText 完全一致，无需修改` };
    }
    const firstIndex = current.indexOf(edit.oldText);
    if (firstIndex < 0) {
      // 尝试定位近似行号帮助模型快速自纠
      const firstLine = edit.oldText.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      let hint = "";
      if (firstLine && firstLine.length >= 6) {
        const lines = current.split(/\r?\n/);
        const near = lines.findIndex((line) => line.includes(firstLine));
        if (near >= 0) hint = `（首行相似内容出现在第 ${near + 1} 行附近，请先用 fs.readFile 读取精确上下文后重试）`;
      }
      return { ok: false, error: `第 ${idx + 1} 项编辑未找到匹配的 oldText${hint}` };
    }
    if (edit.replaceAll) {
      const parts = current.split(edit.oldText);
      totalReplacements += parts.length - 1;
      current = parts.join(edit.newText);
    } else {
      const secondIndex = current.indexOf(edit.oldText, firstIndex + edit.oldText.length);
      if (secondIndex >= 0) {
        return {
          ok: false,
          error: `第 ${idx + 1} 项编辑的 oldText 在文件中匹配到多处；请补充更多上下文行使其唯一，或显式设置 replaceAll: true`
        };
      }
      current = current.slice(0, firstIndex) + edit.newText + current.slice(firstIndex + edit.oldText.length);
      totalReplacements += 1;
    }
  }
  return { ok: true, nextContent: current, replacements: totalReplacements };
}

// Tool output and Git pathspecs use / on every host. Filesystem access still uses native absolute paths.
function relativeToolPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function searchNonGitDirectory(
  baseRoot: string,
  startDir: string,
  query: string,
  filePattern?: string,
  maxMatches = 80
): string[] {
  let matcher: (line: string) => boolean;
  try {
    const regex = new RegExp(query);
    matcher = (line) => regex.test(line);
  } catch {
    matcher = (line) => line.includes(query);
  }
  let pathMatcher: ((rel: string) => boolean) | undefined;
  if (filePattern?.trim()) {
    const escaped = filePattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    const rx = new RegExp(escaped, "i");
    pathMatcher = (rel) => rx.test(rel);
  }
  const matches: string[] = [];
  let visitedFiles = 0;
  const maxFiles = 3000;
  const walk = (dir: string) => {
    if (matches.length >= maxMatches || visitedFiles >= maxFiles) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (matches.length >= maxMatches || visitedFiles >= maxFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      visitedFiles++;
      const rel = relativeToolPath(baseRoot, full);
      if (pathMatcher && !pathMatcher(rel)) continue;
      let stat: fs.Stats;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.size > 512 * 1024) continue;
      let buf: Buffer;
      try { buf = fs.readFileSync(full); } catch { continue; }
      // 跳过含 NUL 字节的二进制文件
      if (buf.subarray(0, 1024).includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i])) {
          matches.push(`${rel}:${i + 1}:${lines[i].slice(0, 240)}`);
          if (matches.length >= maxMatches) return;
        }
      }
    }
  };
  walk(startDir);
  return matches;
}

const MAX_READ_CHARS = 30_000;
const readRange = {
  startLine: z.number().int().min(1).optional().describe("起始行号（从 1 开始）"),
  endLine: z.number().int().min(1).optional().describe("结束行号（含该行）"),
  withLineNumbers: z.boolean().optional().describe("每行前附带行号")
};

function fileExcerpt(raw: string, options: { startLine?: number; endLine?: number; withLineNumbers?: boolean },
  batchBudget?: number) {
  const maxChars = batchBudget ?? MAX_READ_CHARS;
  const { startLine, endLine, withLineNumbers } = options;
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const hasRange = startLine !== undefined || endLine !== undefined;
  if (!hasRange && !withLineNumbers && raw.length <= maxChars) {
    return { totalLines, startLine: 1, endLine: totalLines, truncated: false, content: raw };
  }

  const from = Math.max(1, Math.min(startLine ?? 1, totalLines));
  const requestedEnd = Math.max(from, Math.min(endLine ?? totalLines, totalLines));
  const picked: string[] = [];
  let chars = 0;
  let clippedLine = false;
  for (let lineNo = from; lineNo <= requestedEnd; lineNo++) {
    const line = withLineNumbers || hasRange ? `${lineNo}: ${lines[lineNo - 1]}` : lines[lineNo - 1];
    if ((picked.length || batchBudget !== undefined) && chars + line.length > maxChars) {
      if (!picked.length) {
        picked.push(line.slice(0, maxChars));
        clippedLine = true;
      }
      break;
    }
    picked.push(line);
    chars += line.length + 1;
  }
  const actualEnd = from + picked.length - 1;
  const truncated = clippedLine || actualEnd < requestedEnd;
  const nextHint = clippedLine ? `第 ${from} 行过长，已截断。请用 fs.readFile 单独读取该行。`
    : truncated ? `文件共 ${totalLines} 行，当前仅返回第 ${from}-${actualEnd} 行，请传 startLine: ${actualEnd + 1} 继续读取` : undefined;
  return { totalLines, startLine: from, endLine: actualEnd, truncated, ...(nextHint && { nextHint }), content: picked.join("\n") };
}

export function createWorkspaceTools(
  roots: WorkspaceRoots | string,
  taskId: string,
  requestApproval: ApprovalRequester,
  abortSignal?: AbortSignal,
  canRequestExternalOutput?: () => boolean
) {
  const multiRoot = toRoots(roots).extra.length > 0;
  const rootParam = z.string().optional().describe("仅限 fs.listRoots 列出的根目录，主目录请省略。子目录写入 filePath 或 dir。reference 是隔离任务的只读源项目");
  const batchParams = z.object({
    files: z.array(z.object({
      filePath: z.string().min(1).max(4096),
      root: rootParam,
      ...readRange
    }).strict()).min(1).max(MAX_BATCH_FILES)
  }).strict();
  // A wrong selector is a correctable tool argument. Keep the original root checks
  // and return the failed call to the model without guessing a substitute path.
  const resolveFile = (root: string | undefined, filePath: string, batchRoots?: RootEntry[]) => {
    const entries = batchRoots ?? listRoots(toRoots(roots));
    try {
      return resolveInRoots(entries, root, filePath);
    } catch (err) {
      if (err instanceof OutsideWorkspacePathError) {
        // 拒绝时一并给出被拒路径与当前可访问根目录清单，方便直接改到合法路径。
        const accessible = entries.filter(entry => !entry.unavailable).map(entry => `${entry.name}（${entry.path}）`);
        if (!batchRoots && fullAccessAutoApproval(engineSettings.get()) && canRequestExternalOutput?.()) {
          accessible.push(
            `平台配置文件（${path.join(realDir(daemonConfig.homeDir), "settings.json")}）`,
            `完全访问目录（${realDir(os.homedir())}）`,
            `完全访问目录（${realDir(os.tmpdir())}）`
          );
        }
        return { status: "denied" as const, code: "WORKSPACE_READ_PATH_DENIED" as const,
          error: `${err.message}；当前可访问根目录: ${accessible.join("、")}`,
          hint: "请用 fs.listRoots 查看工作区，选择已授权的路径。无法继续时请说明原因。" };
      }
      if (!(err instanceof UnknownRootError)) throw err;
      return { error: `${err.message}。请用 fs.listRoots 确认项目根目录，子目录写入 filePath。` };
    }
  };
  const retryWritePathHint =
    "原调用未执行。仅当当前任务允许改用项目内路径时，明确改用根目录内的相对 filePath 并重新调用同一工具；" +
    "主根省略 root，附加根只能使用 fs.listRoots 列出的根。临时验证文件可选项目内新路径（如 .ocira/verify/<唯一文件名>），" +
    "验证命令也使用同一相对路径。不得改用终端写工作区外、扩大权限或重试原越界路径；无法改用项目内路径时报告阻塞。";
  // AI SDK treats thrown tool execution errors as a fatal stream error. A
  // denied target is safe to report to the same node as an ordinary result:
  // no approval was requested, no content was written, no path was changed.
  const policyDenial = (reason: string) => ({ status: "denied" as const, code: "READ_ONLY", error: reason });
  const checkMode = (decision?: ApprovalDecision) => {
    const denial = readOnlyWriteDenial();
    if (denial) return policyDenial(denial);
    if (decision?.autoLocal && !fullAccessAutoApproval(engineSettings.get())) {
      return { status: "denied" as const, code: "PERMISSIONS_CHANGED", error: "完全访问授权已变化，未写入文件" };
    }
  };
  const resolveWriteFile = (root: string | undefined, filePath: string) => {
    const denied = checkMode();
    if (denied) return denied;
    const resolved = resolveFile(root, filePath);
    if (!("error" in resolved)) return resolved;
    return workspaceWritePathDenied(resolved.error ?? "根目录无效", retryWritePathHint);
  };

  const candidate = (root: string | undefined, filePath: string): ExternalOutput | undefined => {
    const { sandbox } = engineSettings.get();
    return isPrimarySelector(root) && sandbox.mode === "workspace-write" && canRequestExternalOutput?.()
      ? externalOutputTarget(filePath) : undefined;
  };
  const fullTarget = (root: string | undefined, filePath: string, kind: "file" | "asset" = "file") => {
    return isPrimarySelector(root) && !abortSignal?.aborted && fullAccessAutoApproval(engineSettings.get()) &&
      canRequestExternalOutput?.() ? fullAccessFileTarget(filePath, daemonConfig, kind) : undefined;
  };

  const writeExternalFull = async (file: ExternalOutput, content: string | Buffer, reason: string, previous?: Buffer) => {
    const decision = await requestApproval({
      taskId, riskLevel: "medium", actionType: "fs.writeFile",
      summary: `工作区外文件：${file.target} · ${reason}`,
      payload: { filePath: file.target, rootPath: file.root, policyPath: "", unifiedDiff: "", externalOutput: true,
        outputBytes: typeof content === "string" ? Buffer.byteLength(content) : content.length }
    });
    if (!decision.approved || !decision.autoExternal) return { status: "rejected" as const, message: "完全访问不再有效，未写入文件" };
    return withFileLock(file.target, () => {
      const live = fullTarget(undefined, file.target);
      if (!live || live.target !== file.target || live.root !== file.root) return { status: "denied" as const, message: "权限或路径已变化" };
      try {
        const stat = fs.lstatSync(file.target, { throwIfNoEntry: false });
        if (previous ? !stat || stat.size !== previous.length || !externalContents(file)?.equals(previous) : Boolean(stat)) {
          return { status: "conflict" as const, message: "外部文件已变化，未覆盖文件" };
        }
        if (!previous) {
          fs.mkdirSync(path.dirname(file.target), { recursive: true });
          checkExternalOutput(file);
          fs.writeFileSync(file.target, content, { flag: "wx", mode: 0o600 });
        } else {
          // Replace atomically so an interrupted write cannot truncate an existing file.
          const parent = path.dirname(file.target);
          const staging = fs.mkdtempSync(path.join(parent, ".ocira-file-"));
          try {
            const temp = path.join(staging, "replacement");
            fs.writeFileSync(temp, content, { flag: "wx", mode: stat!.mode & 0o777 });
            const rechecked = fullTarget(undefined, file.target);
            const latest = fs.lstatSync(file.target);
            if (!rechecked || latest.ino !== stat!.ino || latest.dev !== stat!.dev ||
                latest.size !== previous.length || !externalContents(file)?.equals(previous)) {
              return { status: "conflict" as const, message: "外部文件已变化，未覆盖文件" };
            }
            fs.renameSync(temp, file.target);
          } finally { fs.rmSync(staging, { recursive: true, force: true }); }
        }
        return { status: "applied" as const, filePath: file.target, externalOutput: true };
      } catch {
        return { status: "denied" as const, message: "系统拒绝写入或文件路径已变化" };
      }
    });
  };

  const externalContents = (target: ExternalOutput) => {
    const before = fs.lstatSync(target.target, { throwIfNoEntry: false });
    if (!before) return undefined;
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_ASSET_BYTES) throw new Error("外部文件超限或不是普通文件");
    const fd = fs.openSync(target.target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
          stat.size > MAX_ASSET_BYTES) throw new Error("外部文件已变化");
      const buffer = Buffer.alloc(stat.size + 1);
      const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (count !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error("外部文件已变化");
      return buffer.subarray(0, count);
    } finally { fs.closeSync(fd); }
  };

  const exportOnce = async (target: ExternalOutput, content: string | Buffer, reason: string) => {
    const bytes = typeof content === "string" ? Buffer.byteLength(content) : content.length;
    const decision = await requestApproval({
      taskId, riskLevel: "medium", actionType: "fs.writeFile",
      summary: `申请在工作区外新建文件（仅本次）：${target.target} · ${reason}`,
      payload: { filePath: target.target, rootPath: target.root, policyPath: "", unifiedDiff: "", externalOutput: true, outputBytes: bytes }
    });
    if (!decision.approved) return { status: "rejected" as const, message: decision.feedback ?? "工作区外导出未获授权，未写入文件" };
    return withFileLock(target.target, () => {
      const settings = engineSettings.get();
      if (abortSignal?.aborted || readOnlyWriteDenial() || !canRequestExternalOutput?.() ||
          (decision.autoExternal && !fullAccessAutoApproval(settings))) {
        return { status: "denied" as const, message: "任务或权限已变化，未写入文件" };
      }
      try {
        checkExternalOutput(target);
        fs.mkdirSync(path.dirname(target.target), { recursive: true });
        checkExternalOutput(target);
        // Exclusive creation: never overwrite an existing file, including a
        // file or link that appears after the approval is shown.
        fs.writeFileSync(target.target, content, { flag: "wx", mode: 0o600 });
        // This output is not a project edit and earns no project write receipt.
        return { status: "applied" as const, filePath: target.target, externalOutput: true };
      } catch {
        return { status: "denied" as const, message: "导出路径变化、文件已存在或系统拒绝写入。未覆盖任何文件。" };
      }
    });
  };

  return {
    "fs.readFile": tool({
      description:
        "读取工作区文件。完全访问预设下，本机桌面对话也可用明确的绝对路径读取允许的外部普通文件，省略 root。大文件用 startLine / endLine 分段读取（1-based 闭区间）。",
      parameters: z.object({
        filePath: z.string().describe("相对于根目录的文件路径或已授权的绝对路径"),
        ...readRange,
        root: rootParam
      }),
      execute: async ({ filePath, startLine, endLine, withLineNumbers, root }) => {
        let resolved = resolveFile(root, filePath);
        let externalRead: ExternalOutput | undefined;
        if ("error" in resolved) {
          if (resolved.code !== "WORKSPACE_READ_PATH_DENIED") return resolved;
          externalRead = fullTarget(root, filePath);
          if (!externalRead) return resolved;
          resolved = { root: { path: externalRead.root, name: "external", role: "extra" }, fullPath: externalRead.target };
        }
        const { root: entry, fullPath } = resolved;
        if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) return { error: `${filePath} 是目录，请改用 fs.listDir 查看目录内容` };
        if (externalRead && (!stat.isFile() || stat.size > MAX_ASSET_BYTES)) return { error: "外部文件超过大小上限或不是普通文件" };
        let raw: string;
        try { raw = externalRead ? externalContents(externalRead)?.toString("utf8") ?? "" : fs.readFileSync(fullPath, "utf8"); }
        catch (error) {
          if (!externalRead) throw error;
          return { error: "无法读取外部文件或文件已变化" };
        }
        return { filePath, root: entry.name, ...fileExcerpt(raw, { startLine, endLine, withLineNumbers }) };
      }
    }),

    "fs.readFiles": tool({
      description: `并发读取 1–${MAX_BATCH_FILES} 个工作区文本文件。每项可指定不同 root 和行范围，按顺序独立返回内容或错误。总计最多 30000 字符，大文件请用 fs.readFile 分段读取。`,
      parameters: batchParams,
      execute: async (args) => {
        const { files } = batchParams.parse(args);
        const entries = listRoots(toRoots(roots));
        const budget = Math.floor(MAX_READ_CHARS / files.length);
        const results = await Promise.all(files.map(async (item) => {
          const { filePath, root } = item;
          try {
            abortSignal?.throwIfAborted();
            // Batch access is limited to task roots even in the desktop full-access preset.
            const resolved = resolveFile(root, filePath, entries);
            if ("error" in resolved) return { filePath, root, ...resolved };
            const file = await readBoundedFile(resolved.fullPath, abortSignal);
            const source = { filePath, root: resolved.root.name, rootPath: resolved.root.path };
            if (file.binary) return { ...source, error: "二进制文件无法作为文本读取" };
            if (file.truncated) return { ...source, error: "文件超过 2 MiB，请用 fs.readFile 分段读取" };
            return { ...source, ...fileExcerpt(file.content, item, budget) };
          } catch (error) {
            abortSignal?.throwIfAborted();
            return { filePath, root, error: error instanceof Error ? error.message : "文件读取失败" };
          }
        }));
        const failed = results.filter(item => "error" in item).length;
        return { files: results, succeeded: results.length - failed, failed };
      }
    }),

    "fs.listDir": tool({
      description: "列出工作区目录结构（自动跳过 .git / node_modules 等构建依赖目录），便于快速定位项目文件",
      parameters: z.object({
        dirPath: z.string().optional().describe("相对于根目录的子目录路径，默认 '.'"),
        maxDepth: z.number().int().min(1).max(4).optional().describe("遍历深度，默认 2，最大 4"),
        limit: z.number().int().min(1).max(500).optional().describe("最多返回条目数，默认 200"),
        root: rootParam
      }),
      execute: async ({ dirPath, maxDepth, limit, root }) => {
        const resolved = resolveFile(root, dirPath?.trim() || ".");
        if ("error" in resolved) return resolved;
        const { root: entry, fullPath } = resolved;
        if (!fs.existsSync(fullPath)) return { error: `目录不存在: ${dirPath || "."}` };
        if (!fs.statSync(fullPath).isDirectory()) return { error: `${dirPath || "."} 不是目录` };
        const depthCap = Math.min(Math.max(maxDepth ?? 2, 1), 4);
        const itemCap = Math.min(Math.max(limit ?? 200, 1), 500);
        const items: Array<{ path: string; type: "file" | "dir" }> = [];
        let truncated = false;
        const walk = (dir: string, depth: number) => {
          if (items.length >= itemCap) { truncated = true; return; }
          let entries: fs.Dirent[];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          entries.sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          for (const dirent of entries) {
            if (items.length >= itemCap) { truncated = true; return; }
            if (dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(dirent.name)) continue;
            const child = path.join(dir, dirent.name);
            const rel = relativeToolPath(entry.path, child) || dirent.name;
            if (dirent.isDirectory()) {
              items.push({ path: `${rel}/`, type: "dir" });
              if (depth < depthCap) walk(child, depth + 1);
            } else {
              items.push({ path: rel, type: "file" });
            }
          }
        };
        walk(fullPath, 1);
        return { root: entry.name, dirPath: dirPath?.trim() || ".", count: items.length, truncated, entries: items };
      }
    }),

    "fs.searchCode": tool({
      description: "在项目工作区内搜索关键词或正则表达式（支持 Git 与非 Git 目录；可选 dir 指定子目录，filePattern 过滤文件名）",
      parameters: z.object({
        query: z.string().describe("要搜索的字符串或正则表达式"),
        dir: z.string().optional().describe("可选：相对于根目录的子目录路径，如 packages/agent-daemon/src"),
        filePattern: z.string().optional().describe("可选：文件路径过滤通配符，如 *.ts"),
        root: rootParam
      }),
      execute: async ({ query, dir, filePattern, root }) => {
        let entry: { name: string; path: string };
        let searchRelDir = dir?.trim() || "";
        try {
          entry = resolveSafePathInRoots(roots, root, ".").root;
        } catch (err) {
          // 兼容模型把相对子目录误填进 root 参数（例如 root: "packages/agent-daemon/src/db"）
          if (err instanceof UnrecognizedSelectorError && root?.trim() && !path.isAbsolute(root.trim())) {
            const sub = resolveFile(undefined, root.trim());
            if ("error" in sub) return sub;
            entry = sub.root;
            searchRelDir = relativeToolPath(entry.path, sub.fullPath) || ".";
          } else if (err instanceof UnknownRootError) {
            return { error: `${err.message}。请用 fs.listRoots 确认项目根目录，子目录写入 dir。` };
          } else {
            throw err;
          }
        }
        let targetRel = "";
        let targetFull = entry.path;
        if (searchRelDir && searchRelDir !== ".") {
          const resolvedSub = resolveFile(entry.path, searchRelDir);
          if ("error" in resolvedSub) return resolvedSub;
          if (!fs.existsSync(resolvedSub.fullPath)) {
            return { root: entry.name, matches: `目录不存在: ${searchRelDir}` };
          }
          targetFull = resolvedSub.fullPath;
          targetRel = relativeToolPath(entry.path, resolvedSub.fullPath);
        }
        let inGitRepo = false;
        try {
          execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: entry.path, stdio: "ignore" });
          inGitRepo = true;
        } catch {
          inGitRepo = false;
        }
        if (inGitRepo) {
          try {
            const args = ["grep", "-n", "-I", "-e", query];
            const pathspecs: string[] = [];
            if (targetRel && filePattern?.trim()) pathspecs.push(`${targetRel}/${filePattern.trim()}`);
            else if (targetRel) pathspecs.push(targetRel);
            else if (filePattern?.trim()) pathspecs.push(filePattern.trim());
            if (pathspecs.length > 0) args.push("--", ...pathspecs);
            const out = execFileSync("git", args, { cwd: entry.path, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
            const lines = out.split("\n").filter(Boolean);
            return {
              root: entry.name,
              truncated: lines.length > 80,
              matches: lines.slice(0, 80).join("\n") || "未找到匹配项"
            };
          } catch (err) {
            // git grep exit status 1 = no matches; only fall back if git grep errored unexpectedly
            const status = (err as { status?: number })?.status;
            if (status === 1) return { root: entry.name, matches: "未找到匹配项" };
          }
        }
        const fallbackMatches = searchNonGitDirectory(entry.path, targetFull, query, filePattern, 80);
        return {
          root: entry.name,
          truncated: fallbackMatches.length >= 80,
          matches: fallbackMatches.join("\n") || "未找到匹配项"
        };
      }
    }),

    "git.diff": tool({
      description: "查看当前工作区未提交的 Git Diff 代码变更",
      parameters: z.object({ root: rootParam }),
      execute: async ({ root }) => {
        const resolved = resolveFile(root, ".");
        if ("error" in resolved) return resolved;
        const { root: entry } = resolved;
        try {
          const diff = execFileSync("git", ["diff"], { cwd: entry.path, encoding: "utf8" });
          return { root: entry.name, diff: diff.slice(0, 30000) || "工作区干净，暂无未提交变更" };
        } catch (err) {
          return { error: String(err) };
        }
      }
    }),

    "git.status": tool({
      description: "查看当前项目 Git 状态",
      parameters: z.object({ root: rootParam }),
      execute: async ({ root }) => {
        const resolved = resolveFile(root, ".");
        if ("error" in resolved) return resolved;
        const { root: entry } = resolved;
        try {
          const status = execFileSync("git", ["status", "--short"], { cwd: entry.path, encoding: "utf8" });
          return { root: entry.name, status: status || "工作区干净" };
        } catch (err) {
          return { error: String(err) };
        }
      }
    }),

    "fs.editFile": tool({
      description:
        "对已有项目文件进行精准局部修改（推荐优先于 fs.writeFile，避免重写大文件导致截断）。支持单处替换（oldText + newText）或同文件多处原子替换（edits 数组）。会生成 Diff 补丁并经过审批与并发锁校验。",
      parameters: z.object({
        filePath: z.string().describe("相对于根目录的目标文件路径或已授权的绝对路径"),
        oldText: z.string().optional().describe("单处修改时：文件中需要被精确匹配的原始片段（含缩进与换行）"),
        newText: z.string().optional().describe("单处修改时：替换后的新内容"),
        replaceAll: z.boolean().optional().describe("单处修改时：是否替换所有匹配项（默认 false，要求唯一匹配）"),
        edits: z
          .array(
            z.object({
              oldText: z.string().describe("需要被精确匹配的原始片段"),
              newText: z.string().describe("替换后的新内容"),
              replaceAll: z.boolean().optional().describe("是否替换所有匹配项")
            })
          )
          .optional()
          .describe("同文件多处顺序替换列表（与 oldText/newText 二选一）"),
        reason: z.string().optional().default("局部编辑文件").describe("本次修改的简要说明（可选）"),
        root: rootParam
      }),
      execute: async ({ filePath, oldText, newText, replaceAll, edits, reason: rawReason, root }) => {
        const reason = rawReason?.trim() || "局部编辑文件";
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，修改未执行" };
        const resolved = resolveWriteFile(root, filePath);
        if (!("error" in resolved) && resolved.root.role === "reference") return policyDenial("只读参考根禁止写入，请在任务工作树内修改");
        const external = "error" in resolved ? fullTarget(root, filePath) : undefined;
        if ("error" in resolved && !external) return resolved;
        const patchList: FileEditPatch[] = edits && edits.length > 0
          ? edits
          : oldText !== undefined && newText !== undefined
            ? [{ oldText, newText, replaceAll }]
            : [];
        if (external) {
          try {
            const previous = externalContents(external);
            if (!previous) return { error: "外部文件不存在" };
            const old = previous.toString("utf8");
            if (old.includes("\0") || !Buffer.from(old).equals(previous)) return { error: "外部文件不是 UTF-8 文本" };
            const updated = applyFileEdits(old, patchList);
            if (!updated.ok) return { error: updated.error };
            if (Buffer.byteLength(updated.nextContent) > MAX_ASSET_BYTES) return { error: "外部文件超过大小上限" };
            return writeExternalFull(external, updated.nextContent, reason, previous);
          } catch { return { error: "无法读取外部文件或文件超过大小上限" }; }
        }
        if ("error" in resolved) return resolved;
        const { root: entry, fullPath } = resolved;
        if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}。若需创建新文件请改用 fs.writeFile` };
        const oldContent = fs.readFileSync(fullPath, "utf8");
        const applied = applyFileEdits(oldContent, patchList);
        if (!applied.ok) return { error: applied.error };

        const unifiedDiff = createTwoFilesPatch(filePath, filePath, oldContent, applied.nextContent);
        const decision = await requestApproval({
          taskId,
          riskLevel: "medium",
          actionType: "fs.writeFile",
          summary: multiRoot ? `[${entry.name}] 编辑文件 ${filePath}: ${reason}` : `编辑文件 ${filePath}: ${reason}`,
          payload: { filePath, policyPath: path.relative(entry.path, fullPath), unifiedDiff, rootPath: entry.path, rootName: entry.name }
        });
        if (decision.blockedByPolicy) return policyDenial(decision.feedback ?? "执行策略已阻止文件写入");
        if (!decision.approved) {
          return {
            status: "rejected",
            message: decision.feedback
              ? `用户拒绝了此次文件修改，并给出以下审阅意见：\n${decision.feedback}\n请逐条处理后重新提交。`
              : "用户拒绝了此次文件修改操作"
          };
        }
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，修改未执行" };

        const finalContent = typeof decision.content === "string" ? decision.content : applied.nextContent;
        return withFileLock(fullPath, () => {
          if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
          const denied = checkMode(decision);
          if (denied) return denied;
          checkWriteTarget(entry.path, fullPath);
          const currentContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
          if (currentContent !== oldContent) {
            return {
              status: "conflict",
              filePath,
              message: "文件在审批期间已被其他并发节点或任务修改，本次编辑已阻止。请重新 fs.readFile 获取最新内容后重试。"
            };
          }
          fs.writeFileSync(fullPath, finalContent, "utf8");
          decision.onApplied?.();
          return { status: "applied", filePath, root: entry.name, editsApplied: applied.replacements };
        });
      }
    }),

    "fs.writeFile": tool({
      description: "创建或覆盖项目文件。普通桌面对话可用明确绝对路径新建临时文件或导出文件；完全访问下也可编辑明确指定的外部普通文件，受操作系统权限限制。",
      parameters: z.object({
        filePath: z.string().describe("相对于项目根目录的文件路径或已授权的绝对路径"),
        newContent: z.string().describe("完整的最新文件内容"),
        reason: z.string().optional().default("写入文件").describe("本次修改的简要说明（可选）"),
        root: rootParam
      }),
      execute: async ({ filePath, newContent, reason: rawReason, root }) => {
        const reason = rawReason?.trim() || "写入文件";
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
        const resolved = resolveWriteFile(root, filePath);
        if (!("error" in resolved) && resolved.root.role === "reference") return policyDenial("只读参考根禁止写入，请在任务工作树内修改");
        if ("error" in resolved) {
          if (Buffer.byteLength(newContent) > MAX_ASSET_BYTES) return resolved;
          const full = fullTarget(root, filePath);
          if (full) {
            try { return writeExternalFull(full, newContent, reason, externalContents(full)); }
            catch { return { error: "无法读取外部文件或文件超过大小上限" }; }
          }
          const target = candidate(root, filePath);
          return target ? exportOnce(target, newContent, reason) : resolved;
        }
        const { root: entry, fullPath } = resolved;
        const existed = fs.existsSync(fullPath);
        const oldContent = existed ? fs.readFileSync(fullPath, "utf8") : "";
        const unifiedDiff = createTwoFilesPatch(filePath, filePath, oldContent, newContent);
        const decision = await requestApproval({
          taskId,
          riskLevel: "medium",
          actionType: "fs.writeFile",
          summary: multiRoot ? `[${entry.name}] 修改文件 ${filePath}: ${reason}` : `修改文件 ${filePath}: ${reason}`,
          payload: { filePath, policyPath: path.relative(entry.path, fullPath), unifiedDiff, rootPath: entry.path, rootName: entry.name }
        }, !existed && entry.role === "primary" && !newContent.includes("\0") ? Buffer.byteLength(newContent) : undefined);
        if (decision.blockedByPolicy) return policyDenial(decision.feedback ?? "执行策略已阻止文件写入");
        if (!decision.approved) {
          return {
            status: "rejected",
            message: decision.feedback
              ? `用户拒绝了此次文件写入，并给出以下审阅意见：\n${decision.feedback}\n请逐条处理后重新提交写入。`
              : "用户拒绝了此次文件写入操作"
          };
        }
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };

        // 按真实路径加锁串行化写入；审批等待期间文件可能被其他并发节点/任务修改，
        // 落盘前重读校验，防止基于过期内容的写入悄悄覆盖他人变更（lost update）
        // 逐块接受：用户可能只勾选了部分 hunk，按回传内容落盘而不是模型提案
        const finalContent = typeof decision.content === "string" ? decision.content : newContent;

        return withFileLock(fullPath, () => {
          if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
          const denied = checkMode(decision);
          if (denied) return denied;
          checkWriteTarget(entry.path, fullPath);
          const currentContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
          if (currentContent !== oldContent) {
            return {
              status: "conflict",
              filePath,
              message: "文件在审批期间已被其他并发节点或任务修改，本次写入已阻止。请重新 fs.readFile 获取最新内容，合并你的修改后重试。"
            };
          }
          if (decision.reviewedNewFile) {
            const { sandbox, approval } = engineSettings.get();
            if (sandbox.mode !== "workspace-write" || approval.policy !== "by-risk" || approval.reviewer !== "codex-guardian") {
              return { status: "denied", error: "Guardian 审阅设置已改变，未创建文件" };
            }
            try {
              fs.mkdirSync(path.dirname(fullPath), { recursive: true });
              checkWriteTarget(entry.path, fullPath);
              fs.writeFileSync(fullPath, newContent, { flag: "wx", mode: 0o600 });
            }
            catch { return { status: "conflict", error: "新文件目标已存在或无法创建；未覆盖文件" }; }
          } else {
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, finalContent, "utf8");
          }
          decision.onApplied?.();
          return { status: "applied", filePath, root: entry.name };
        });
      }
    }),

    "fs.writeAsset": tool({
      description:
        "把 AI 生成的素材（图片 / 图标 / PDF / 字体等）真实写入项目工作区：支持 text（如 SVG 源码）、base64 与 data URL，自动按内容嗅探校正 MIME 与大小。" +
        "交付给用户的素材必须用它写进项目，不能只在回复里声称「已生成」。写入遵守当前权限和审批设置。",
      parameters: z.object({
        filePath: z.string().describe("相对于根目录的目标文件路径或已授权的绝对路径（含扩展名），如 assets/logo.svg"),
        text: z.string().optional().describe("文本类素材内容（如 SVG 源码）；与 base64 / dataUrl 三选一"),
        base64: z.string().optional().describe("二进制素材的 base64 内容；与 text / dataUrl 三选一"),
        dataUrl: z.string().optional().describe("data:image/png;base64,... 形式的完整 data URL"),
        mimeType: z.string().optional().describe("素材 MIME，如 image/png；缺省按扩展名与内容嗅探推断"),
        reason: z.string().optional().default("写入素材文件").describe("本次写入的简要说明（可选）"),
        root: rootParam
      }),
      execute: async ({ filePath, text, base64, dataUrl, mimeType, reason: rawReason, root }) => {
        const reason = rawReason?.trim() || "写入素材文件";
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
        const resolved = resolveWriteFile(root, filePath);
        if (!("error" in resolved) && resolved.root.role === "reference") return policyDenial("只读参考根禁止写入，请在任务工作树内修改");
        const externalFull = "error" in resolved ? fullTarget(root, filePath, "asset") : undefined;
        const external = "error" in resolved && !externalFull ? candidate(root, filePath) : undefined;
        if ("error" in resolved && !external && !externalFull) return resolved;

        let buffer: Buffer | undefined;
        let declaredMime = mimeType;
        if (dataUrl?.trim()) {
          const match = /^data:([^;,]+)?(;base64)?,/i.exec(dataUrl.trim());
          if (!match) return { error: "dataUrl 格式不正确，应形如 data:image/png;base64,...." };
          declaredMime = declaredMime ?? match[1];
          const body = dataUrl.trim().slice(match[0].length);
          buffer = match[2]
            ? Buffer.from(body.replace(/\s+/g, ""), "base64")
            : Buffer.from(decodeURIComponent(body), "utf8");
        } else if (base64?.trim()) {
          buffer = Buffer.from(base64.replace(/\s+/g, ""), "base64");
        } else if (typeof text === "string") {
          buffer = Buffer.from(text, "utf8");
        }
        if (!buffer || buffer.length === 0) {
          return { error: "必须提供 text / base64 / dataUrl 之一，且内容不能为空" };
        }
        if (buffer.length > MAX_ASSET_BYTES) {
          return { error: `素材过大（${buffer.length} 字节），单文件上限 ${MAX_ASSET_BYTES} 字节` };
        }
        const mime = resolveAssetMime(buffer, declaredMime, filePath);

        if (externalFull) {
          try { return writeExternalFull(externalFull, buffer, reason, externalContents(externalFull)); }
          catch { return { error: "无法读取外部文件或文件超过大小上限" }; }
        }
        if (external) return exportOnce(external, buffer, reason);
        if ("error" in resolved) return resolved;
        const { root: entry, fullPath } = resolved;

        const snapshot = () => {
          try {
            const stat = fs.statSync(fullPath);
            return `${stat.size}:${stat.mtimeMs}`;
          } catch {
            return "";
          }
        };
        const before = snapshot();
        // 二进制素材无法按行审阅：用可读摘要作为审批时的 Diff 文本
        const oldSummary = before ? `（已有文件 ${before.split(":")[0]} 字节）` : "";
        const newSummary = `（新素材 ${buffer.length} 字节 · ${mime}）`;
        const unifiedDiff = createTwoFilesPatch(filePath, filePath, oldSummary, newSummary);
        const decision = await requestApproval({
          taskId,
          riskLevel: "medium",
          actionType: "fs.writeFile",
          summary: multiRoot ? `[${entry.name}] 写入素材 ${filePath}: ${reason}` : `写入素材 ${filePath}: ${reason}`,
          payload: { filePath, policyPath: path.relative(entry.path, fullPath), unifiedDiff, rootPath: entry.path, rootName: entry.name }
        });
        if (decision.blockedByPolicy) return policyDenial(decision.feedback ?? "执行策略已阻止文件写入");
        if (!decision.approved) {
          return {
            status: "rejected",
            message: decision.feedback
              ? `用户拒绝了此次素材写入，并给出以下审阅意见：\n${decision.feedback}\n请逐条处理后重新提交。`
              : "用户拒绝了此次素材写入操作"
          };
        }
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };

        return withFileLock(fullPath, () => {
          if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
          const denied = checkMode(decision);
          if (denied) return denied;
          checkWriteTarget(entry.path, fullPath);
          // 审批期间同路径文件被其他节点/任务改写时阻止写入，避免不知不觉覆盖已有素材
          if (snapshot() !== before) {
            return {
              status: "conflict",
              filePath,
              message: "目标文件在审批期间已被其他并发节点或任务修改，本次写入已阻止。请重新确认后再写入。"
            };
          }
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, buffer);
          decision.onApplied?.();
          return { status: "applied", filePath, root: entry.name, bytes: buffer.length, mimeType: mime };
        });
      }
    }),

    "fs.listRoots": tool({
      description: "列出主目录、附加目录和只读参考根。隔离任务可从 reference 读取源项目中尚未提交的改动",
      parameters: z.object({}),
      execute: async () => ({
        roots: listRoots(toRoots(roots)).filter(entry => !entry.unavailable)
          .map(entry => ({ ...entry, writable: entry.role !== "reference" && !readOnlyWriteDenial() }))
      })
    })
  };
}
