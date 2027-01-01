import fs from "node:fs";
import path from "node:path";
import type { CoreTool } from "ai";
import { isWorkspaceWriteTool, workspaceWritePathDenied } from "./workspace-write-path.js";

/** Undefined takes an exclusive writer slot. [] is a strictly read-only claim. */
export type WriteScope = readonly string[] | undefined;

export function relativeName(raw: string, fileOnly = false): string {
  if (typeof raw !== "string" || !raw || raw.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}:*?"<>|\[\]{}]/u.test(raw) ||
      fileOnly && /[\\/]$/u.test(raw)) {
    throw new Error("写入范围必须为主项目内具体的相对文件或目录");
  }
  const name = raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (name.split("/").some((part) => !part || part.trim() !== part || part.endsWith(".") ||
      /^(?:\.git|node_modules|(?:com[1-9]|lpt[1-9]|con|nul|prn|aux)(?:\..*)?)$/i.test(part))) {
    throw new Error("写入范围不能包含绝对路径、上级目录、通配符或保留目录");
  }
  return name;
}

/** Also called inside the file lock: approval can outlive the original path. */
export function checkWriteTarget(root: string, absolute: string): void {
  const rel = path.relative(root, absolute);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error("目标超出工作区");
  }
  let current = root;
  if (fs.realpathSync(root) !== root) throw new Error("工作区路径已变化，请重新检查");
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
      throw new Error("写入目标包含链接或特殊文件，请改为明确的真实文件路径");
    }
    if (!stat.isDirectory() && current !== absolute) throw new Error("写入目标的父路径不是目录");
  }
}

const fold = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase();
const inside = (name: string, base: string) => name === base || name.startsWith(base + "/");

export function scopesOverlap(a: WriteScope, b: WriteScope): boolean {
  if (a?.length === 0 || b?.length === 0) return false;
  if (!a || !b) return true;
  return a.some((x) => b.some((y) => inside(fold(x), fold(y)) || inside(fold(y), fold(x))));
}

export function preflightWriteScope(root: string, paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length > 16) throw new Error("最多声明 16 个写入目标");
  if (paths.length === 0) return [];
  const base = fs.realpathSync(root);
  const result: string[] = [];
  for (const raw of paths) {
    const name = relativeName(raw);
    checkWriteTarget(base, path.join(base, name));
    if (scopesOverlap(result, [name])) throw new Error("同一节点写入范围重复或重叠，请只保留父目录");
    result.push(name);
  }
  return result;
}

export function assertScopedPath(root: string, scope: readonly string[], raw: string): string {
  const [name] = preflightWriteScope(root, [raw]);
  if (!name || !scope.some((base) => inside(name, base))) throw new Error("目标超出本节点声明的写入范围");
  return name;
}

const readTools = new Set([
  "fs.readFile", "fs.readFiles", "fs.listDir", "fs.searchCode", "fs.listRoots", "git.diff", "git.status",
  "agent.reportProgress", "agent.readHandoff", "workflow.readHandoff", "group.readSource", "attachment.read", "plan.update", "user.ask", "history.readRound",
  // Isolated session document artifacts never touch the workspace filesystem.
  "create.document"
]);
const normalized = (name: string) => name.replaceAll("_", ".");

export function scopeDescription(scope: WriteScope): string {
  if (!scope) return "";
  return scope.length ? "【写入边界】仅可用文件工具编辑主项目下这些相对路径，禁止终端或转派：" + JSON.stringify(scope)
    : "【只读节点】只读取和交接，不得写入、执行命令或转派。";
}

/** Apply after combining every source (including dynamically supplied tools), before profile selection. */
export function scopeTools(catalog: Record<string, CoreTool>, root: string, scope: WriteScope): Record<string, CoreTool> {
  if (!scope) return catalog;
  const scopedDenial = (error: string) => workspaceWritePathDenied(error,
    `原调用未执行。省略 root，并在本节点已声明的写入范围内选择相对 filePath 后重试：${JSON.stringify(scope)}。` +
    "如果这些路径不能满足任务，报告阻塞，不要改用其他工具或擅自扩大写入范围。");
  const output: Record<string, CoreTool> = {};
  for (const [key, entry] of Object.entries(catalog)) {
    const name = normalized(key);
    if (readTools.has(name)) output[key] = entry;
    if (name === "fs.listRoots" && entry.execute) {
      const list = entry.execute;
      output[key] = { ...entry, execute: async (args, context) => {
        const result = await list(args, context);
        if (!Array.isArray(result?.roots)) return result;
        return { ...result, roots: result.roots.map((item: Record<string, unknown>) => ({
          ...item, writable: false,
          writeAccess: item.role !== "primary" || !scope.length ? "read-only"
            : item.writeAccess === "allowed" ? "by-path" : item.writeAccess
        })) };
      } };
    }
    if (!scope.length || !isWorkspaceWriteTool(name) || !entry.execute) continue;
    const execute = entry.execute;
    output[key] = {
      ...entry,
      execute: async (args, context) => {
        if (args.root != null && args.root !== "" && args.root !== ".") {
          return scopedDenial("只允许写入主项目");
        }
        try {
          args = { ...args, root: undefined, filePath: assertScopedPath(root, scope, args.filePath) };
        } catch (e) {
          return scopedDenial(e instanceof Error ? e.message : "写入范围无效");
        }
        return execute(args, context);
      }
    };
  }
  return output;
}

export function requireScopedDelivery(scope: WriteScope, receipts?: readonly { toolName: string; status: string }[]): void {
  if (!scope?.length) return;
  const writes = receipts?.filter((entry) => isWorkspaceWriteTool(entry.toolName));
  if (!writes?.length || writes.at(-1)?.status !== "ok") throw new Error("未取得范围内的成功写入回执，不放行依赖任务");
}
