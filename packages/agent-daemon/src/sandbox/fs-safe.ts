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
  const selector = rootSelector?.trim();

  if (selector) {
    const wanted = fs.existsSync(selector) ? fs.realpathSync(path.resolve(selector)) : path.resolve(selector);
    const entry = entries.find((e) => e.path === wanted || e.name === selector);
    if (!entry) {
      // 把可用根目录一并回给模型：否则模型只会反复猜同一个子目录，白跑若干步
      const available = entries.map((e) => `${e.name}（${e.path}）`).join("、");
      throw new Error(
        `未知的根目录: ${selector}；可用根目录: ${available}。`
          + ` 用法：root 省略（相对路径落在主根 ${entries[0].name}），或传根名，或传根目录的绝对路径。`
      );
    }
    const fullPath = resolveRealPath(entry.path, targetPath);
    if (!isInside(entry.path, fullPath)) {
      throw new Error(`[Security] 拒绝访问工作区之外的路径: ${targetPath}`);
    }
    return { root: entry, fullPath };
  }

  if (path.isAbsolute(targetPath)) {
    const real = resolveRealPath(entries[0].path, targetPath);
    const hits = entries.filter((e) => isInside(e.path, real)).sort((a, b) => b.path.length - a.path.length);
    if (hits.length === 0) {
      throw new Error(`[Security] 拒绝访问工作区之外的路径: ${targetPath}`);
    }
    return { root: hits[0], fullPath: real };
  }

  const primary = entries[0];
  const fullPath = resolveRealPath(primary.path, targetPath);
  if (!isInside(primary.path, fullPath)) {
    throw new Error(`[Security] 拒绝访问工作区之外的路径: ${targetPath}`);
  }
  return { root: primary, fullPath };
}

export function createWorkspaceTools(
  roots: WorkspaceRoots | string,
  taskId: string,
  requestApproval: ApprovalRequester,
  abortSignal?: AbortSignal
) {
  const multiRoot = toRoots(roots).extra.length > 0;
  const rootParam = z.string().optional().describe("根目录名或绝对路径；缺省 = 主目录");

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
        let entry: { name: string; path: string };
        let searchRelDir = dir?.trim() || "";
        try {
          entry = resolveSafePathInRoots(roots, root, ".").root;
        } catch (err) {
          // 兼容模型把相对子目录误填进 root 参数（例如 root: "packages/agent-daemon/src/db"）
          if (root?.trim() && !path.isAbsolute(root.trim())) {
            const sub = resolveSafePathInRoots(roots, undefined, root.trim());
            entry = sub.root;
            searchRelDir = path.relative(entry.path, sub.fullPath) || ".";
          } else {
            throw err;
          }
        }
        let targetRel = "";
        if (searchRelDir && searchRelDir !== ".") {
          const resolvedSub = resolveSafePathInRoots(roots, entry.name, searchRelDir);
          if (!fs.existsSync(resolvedSub.fullPath)) {
            return { root: entry.name, matches: `目录不存在: ${searchRelDir}` };
          }
          targetRel = path.relative(entry.path, resolvedSub.fullPath);
        }
        try {
          const args = ["grep", "-n", "-I", "--", query];
          if (targetRel) args.push("--", targetRel);
          const out = execFileSync("git", args, { cwd: entry.path, encoding: "utf8" });
          return { root: entry.name, matches: out.split("\n").slice(0, 60).join("\n") || "未找到匹配项" };
        } catch {
          return { root: entry.name, matches: "未找到匹配项或当前目录非 Git 仓库" };
        }
      }
    }),

    "git.diff": tool({
      description: "查看当前工作区未提交的 Git Diff 代码变更",
      parameters: z.object({ root: rootParam }),
      execute: async ({ root }) => {
        const { root: entry } = resolveSafePathInRoots(roots, root, ".");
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
        const { root: entry } = resolveSafePathInRoots(roots, root, ".");
        try {
          const status = execFileSync("git", ["status", "--short"], { cwd: entry.path, encoding: "utf8" });
          return { root: entry.name, status: status || "工作区干净" };
        } catch (err) {
          return { error: String(err) };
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
