import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTwoFilesPatch } from "diff";
import { tool } from "ai";
import { z } from "zod";
import { withFileLock } from "./file-locks.js";
import type { ApprovalDecision } from "./approvals.js";

type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "fs.writeFile";
  summary: string;
  payload: { filePath: string; unifiedDiff: string; rootPath?: string; rootName?: string };
}) => Promise<ApprovalDecision>;

/**
 * 多根工作区：primary = 主目录（终端 cwd / 工作树基准），extra = 附加根
 * （各自独立 Git 仓库，直接访问原目录、无工作树隔离）。
 */
export interface WorkspaceRoots {
  primary: string;
  extra: string[];
}

interface RootEntry {
  /** realpath 后的绝对路径 */
  path: string;
  name: string;
  role: "primary" | "extra";
}

export interface ResolvedPath {
  root: RootEntry;
  fullPath: string;
}

/** 命令（git / grep）实际生效的工作范围 */
export interface RootScope {
  rootName: string;
  /** 根目录的 realpath 绝对路径 */
  rootPath: string;
  /** 相对根的子目录，"." = 根本身 */
  subPath: string;
  /** 命令实际工作目录（= rootPath 或 rootPath 内的子目录） */
  cwd: string;
}

const OUTSIDE_WORKSPACE_MESSAGE = "拒绝访问工作区之外的路径";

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
    const real = fs.realpathSync(path.resolve(trimmed));
    if (seen.has(real)) return;
    seen.add(real);
    entries.push({ path: real, name: path.basename(real) || real, role });
  };
  push(roots.primary, "primary");
  for (const extra of roots.extra) push(extra, "extra");
  if (entries.length === 0) throw new Error("[Security] 工作区根目录为空");
  return entries;
}

/**
 * 模型常把「主目录」写成点路径（"."、"./"、".\\"），统一视为缺省主根。
 * 否则这类入参会因为「既不是根名也不是根绝对路径」被误判成未知根目录。
 */
function isPrimarySelector(selector: string): boolean {
  const trimmed = selector.trim().replace(/[\\/]+$/, "");
  return trimmed === "" || trimmed === ".";
}

function isOutsideWorkspaceError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(OUTSIDE_WORKSPACE_MESSAGE);
}

/**
 * 解析目标路径的真实位置：防软链接逃逸（字符串前缀判断挡不住指向工作区外的 symlink）。
 * 找到最深的已存在祖先目录，realpath 解析其真实位置后拼回剩余路径。
 */
function resolveRealPath(base: string, targetPath: string): string {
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

function isInside(root: string, real: string): boolean {
  return real === root || real.startsWith(root + path.sep);
}

/**
 * 多根路径解析（逐根校验，不做「任一命中即放行」的宽松合并）：
 * - root 显式给出（根名或绝对路径）→ 只在该根内解析；
 * - root 给出点路径（"." / "./"）→ 视同缺省，走主根；
 * - root 缺省且为绝对路径 → 取 realpath 前缀匹配最长的根；
 * - root 缺省且为相对路径 → 主目录。
 * 任一根之外的路径一律拒绝。
 */
export function resolveSafePathInRoots(
  roots: WorkspaceRoots | string,
  rootSelector: string | undefined,
  targetPath: string
): ResolvedPath {
  const entries = listRoots(toRoots(roots));
  const rawSelector = rootSelector?.trim();
  const selector = rawSelector && !isPrimarySelector(rawSelector) ? rawSelector : undefined;

  if (selector) {
    const wanted = fs.existsSync(selector) ? fs.realpathSync(path.resolve(selector)) : path.resolve(selector);
    const entry = entries.find((e) => e.path === wanted || e.name === selector);
    if (!entry) throw new Error(`未知的根目录: ${selector}`);
    const fullPath = resolveRealPath(entry.path, targetPath);
    if (!isInside(entry.path, fullPath)) {
      throw new Error(`[Security] ${OUTSIDE_WORKSPACE_MESSAGE}: ${targetPath}`);
    }
    return { root: entry, fullPath };
  }

  if (path.isAbsolute(targetPath)) {
    const real = resolveRealPath(entries[0].path, targetPath);
    const hits = entries.filter((e) => isInside(e.path, real)).sort((a, b) => b.path.length - a.path.length);
    if (hits.length === 0) {
      throw new Error(`[Security] ${OUTSIDE_WORKSPACE_MESSAGE}: ${targetPath}`);
    }
    return { root: hits[0], fullPath: real };
  }

  const primary = entries[0];
  const fullPath = resolveRealPath(primary.path, targetPath);
  if (!isInside(primary.path, fullPath)) {
    throw new Error(`[Security] ${OUTSIDE_WORKSPACE_MESSAGE}: ${targetPath}`);
  }
  return { root: primary, fullPath };
}

/**
 * 解析「根目录选择器」到命令工作目录（git / grep 用）：
 * - 缺省 / "." / "./" → 主根；
 * - 根名或根绝对路径 → 该根；
 * - 相对或绝对子目录（模型常把它误填进 root 参数，如 "packages/agent-daemon/src/db"）→ 该子目录，
 *   必须落在某个根内且是已存在目录；
 * - 越界的子目录按安全拒绝处理，其余保留「未知的根目录」。
 */
export function resolveRootScope(roots: WorkspaceRoots | string, rootSelector?: string): RootScope {
  const normalized = toRoots(roots);
  const entries = listRoots(normalized);
  const primary = entries[0];
  const selector = rootSelector?.trim();
  if (!selector || isPrimarySelector(selector)) {
    return { rootName: primary.name, rootPath: primary.path, subPath: ".", cwd: primary.path };
  }

  try {
    const { root } = resolveSafePathInRoots(normalized, selector, ".");
    return { rootName: root.name, rootPath: root.path, subPath: ".", cwd: root.path };
  } catch (err) {
    let fallbackError: unknown;
    try {
      const sub = resolveSafePathInRoots(normalized, undefined, selector);
      if (fs.existsSync(sub.fullPath) && fs.statSync(sub.fullPath).isDirectory()) {
        return {
          rootName: sub.root.name,
          rootPath: sub.root.path,
          subPath: path.relative(sub.root.path, sub.fullPath) || ".",
          cwd: sub.fullPath
        };
      }
    } catch (subErr) {
      fallbackError = subErr;
    }
    // 越界（如 root: "../outside"）保留安全拒绝错误；其余保留「未知的根目录」
    if (isOutsideWorkspaceError(fallbackError)) throw fallbackError;
    throw err;
  }
}

function describeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw.trim() || "命令执行失败";
}

function rootNamesHint(roots: WorkspaceRoots | string): string[] {
  try {
    return listRoots(toRoots(roots)).map((entry) => entry.name);
  } catch {
    return [];
  }
}

const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export function createWorkspaceTools(
  roots: WorkspaceRoots | string,
  taskId: string,
  requestApproval: ApprovalRequester,
  abortSignal?: AbortSignal
) {
  const multiRoot = toRoots(roots).extra.length > 0;
  const rootParam = z
    .string()
    .optional()
    .describe("根目录名或绝对路径；缺省 = 主目录（也可传 \".\"，不要传进程 cwd 之外的猜测路径）");

  return {
    "fs.readFile": tool({
      description: "读取项目工作区内的指定文件内容",
      parameters: z.object({
        filePath: z.string().describe("相对于根目录的文件路径（也可用落在任一根内的绝对路径）"),
        root: rootParam
      }),
      execute: async ({ filePath, root }) => {
        const { root: entry, fullPath } = resolveSafePathInRoots(roots, root, filePath);
        if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
        const content = fs.readFileSync(fullPath, "utf8");
        return { filePath, root: entry.name, content: content.slice(0, 30000) };
      }
    }),

    "fs.searchCode": tool({
      description: "在项目工作区内搜索关键词或函数定义（可选 dir 指定相对子目录）",
      parameters: z.object({
        query: z.string().describe("要搜索的字符串或正则表达式"),
        dir: z.string().optional().describe("可选：相对于根目录的子目录路径，如 packages/agent-daemon/src"),
        root: rootParam
      }),
      execute: async ({ query, dir, root }) => {
        // root 兼容：缺省 / "." / 根名 / 根绝对路径 / 被误填的子目录
        const scope = resolveRootScope(roots, root);
        let targetRel = scope.subPath;
        const dirRel = dir?.trim();
        if (dirRel && !isPrimarySelector(dirRel)) {
          const joined = path.isAbsolute(dirRel) ? dirRel : path.join(scope.subPath, dirRel);
          const resolvedSub = resolveSafePathInRoots(roots, scope.rootPath, joined);
          if (!fs.existsSync(resolvedSub.fullPath)) {
            return { root: scope.rootName, matches: `目录不存在: ${dirRel}` };
          }
          targetRel = path.relative(scope.rootPath, resolvedSub.fullPath);
        }
        try {
          const args = ["grep", "-n", "-I", "--", query];
          if (targetRel && targetRel !== ".") args.push("--", targetRel);
          const out = execFileSync("git", args, {
            cwd: scope.rootPath,
            encoding: "utf8",
            maxBuffer: GIT_MAX_BUFFER
          });
          return { root: scope.rootName, matches: out.split("\n").slice(0, 60).join("\n") || "未找到匹配项" };
        } catch {
          return { root: scope.rootName, matches: "未找到匹配项或当前目录非 Git 仓库" };
        }
      }
    }),

    "git.diff": tool({
      description: "查看当前工作区未提交的 Git Diff 代码变更",
      parameters: z.object({ root: rootParam }),
      execute: async ({ root }) => {
        try {
          const scope = resolveRootScope(roots, root);
          const diff = execFileSync("git", ["diff"], {
            cwd: scope.cwd,
            encoding: "utf8",
            maxBuffer: GIT_MAX_BUFFER
          });
          return { root: scope.rootName, diff: diff.slice(0, 30000) || "工作区干净，暂无未提交变更" };
        } catch (err) {
          // 根选择器非法 / 非 Git 仓库：返回结构化错误，避免整轮工具调用直接失败
          return { error: describeError(err), roots: rootNamesHint(roots) };
        }
      }
    }),

    "git.status": tool({
      description: "查看当前项目 Git 状态",
      parameters: z.object({ root: rootParam }),
      execute: async ({ root }) => {
        try {
          const scope = resolveRootScope(roots, root);
          const status = execFileSync("git", ["status", "--short"], {
            cwd: scope.cwd,
            encoding: "utf8",
            maxBuffer: GIT_MAX_BUFFER
          });
          return { root: scope.rootName, status: status || "工作区干净" };
        } catch (err) {
          return { error: describeError(err), roots: rootNamesHint(roots) };
        }
      }
    }),

    "fs.writeFile": tool({
      description: "创建或覆盖修改项目文件（会先生成 Diff 补丁并请求用户审批；并发写入同一文件时自动串行化并检测冲突）",
      parameters: z.object({
        filePath: z.string().describe("相对于根目录的目标文件路径"),
        newContent: z.string().describe("完整的最新文件内容"),
        reason: z.string().describe("本次修改的简要说明"),
        root: rootParam
      }),
      execute: async ({ filePath, newContent, reason, root }) => {
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
        const { root: entry, fullPath } = resolveSafePathInRoots(roots, root, filePath);
        const oldContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
        const unifiedDiff = createTwoFilesPatch(filePath, filePath, oldContent, newContent);
        const decision = await requestApproval({
          taskId,
          riskLevel: "medium",
          actionType: "fs.writeFile",
          summary: multiRoot ? `[${entry.name}] 修改文件 ${filePath}: ${reason}` : `修改文件 ${filePath}: ${reason}`,
          payload: { filePath, unifiedDiff, rootPath: entry.path, rootName: entry.name }
        });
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
          const currentContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
          if (currentContent !== oldContent) {
            return {
              status: "conflict",
              filePath,
              message: "文件在审批期间已被其他并发节点或任务修改，本次写入已阻止。请重新 fs.readFile 获取最新内容，合并你的修改后重试。"
            };
          }
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, finalContent, "utf8");
          return { status: "applied", filePath, root: entry.name };
        });
      }
    }),

    "fs.listRoots": tool({
      description: "列出本次任务可访问的全部根目录（主目录 + 附加目录）",
      parameters: z.object({}),
      execute: async () => ({
        roots: listRoots(toRoots(roots)).map((entry) => ({ name: entry.name, path: entry.path, role: entry.role }))
      })
    })
  };
}
