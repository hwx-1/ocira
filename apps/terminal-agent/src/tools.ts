import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * 本机工具集：命名与本地 Daemon 的工具保持一致（fs.* / pty.*），
 * 便于专家的 allowedTools 语义在两条执行路径上通用。
 * 所有写操作与高危命令都要经人工放行；路径严格限制在工作区内。
 */

export interface ApprovalRequest {
  title: string;
  detail: string;
}

export interface ToolContext {
  root: string;
  autoApprove: boolean;
  approve: (request: ApprovalRequest) => Promise<boolean>;
  signal?: AbortSignal;
}

export const toolDefinitions = [
  {
    type: "function",
    function: {
      name: "fs.readFile",
      description: "读取工作区内文本文件的内容",
      parameters: {
        type: "object",
        properties: { filePath: { type: "string", description: "相对工作区的文件路径" } },
        required: ["filePath"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "fs.listFiles",
      description: "列出工作区目录结构",
      parameters: {
        type: "object",
        properties: {
          dirPath: { type: "string", description: "相对工作区的目录，默认根目录" },
          depth: { type: "number", description: "递归层数，默认 2" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "fs.searchCode",
      description: "用正则搜索工作区文本文件",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "正则表达式" },
          dirPath: { type: "string", description: "搜索目录，默认根目录" },
          glob: { type: "string", description: "文件名通配，如 *.ts" }
        },
        required: ["pattern"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "fs.writeFile",
      description: "写入或覆盖工作区文件（会生成 diff 并等待用户放行）",
      parameters: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "相对工作区的文件路径" },
          newContent: { type: "string", description: "完整的新文件内容" },
          reason: { type: "string", description: "一句话说明改动意图" }
        },
        required: ["filePath", "newContent"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "pty.execCommand",
      description: "在工作区执行终端命令（只读命令直接放行，其余等待用户放行）",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeoutMs: { type: "number", description: "超时毫秒，默认 120000" }
        },
        required: ["command"]
      }
    }
  }
];

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "target", ".venv"]);
const MAX_READ_CHARS = 200_000;
const MAX_COMMAND_OUTPUT = 100_000;

/** 取「最深已存在祖先」的 realpath 再比对，拦下软链与 ../ 穿越 */
export function resolveSafePath(root: string, target: string): string {
  const realRoot = fs.realpathSync(path.resolve(root));
  const resolved = path.resolve(realRoot, target);
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = fs.realpathSync(probe);
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
    throw new Error(`路径越出工作区：${target}`);
  }
  return resolved;
}

function relative(root: string, target: string): string {
  return path.relative(fs.realpathSync(path.resolve(root)), target) || ".";
}

function readTextFile(fullPath: string): string {
  const buffer = fs.readFileSync(fullPath);
  if (buffer.includes(0)) throw new Error("二进制文件，无法作为文本读取");
  const text = buffer.toString("utf8");
  return text.length > MAX_READ_CHARS ? `${text.slice(0, MAX_READ_CHARS)}\n…（内容过长已截断）` : text;
}

function listFiles(root: string, dirPath: string, depth: number): string {
  const start = resolveSafePath(root, dirPath);
  const results: string[] = [];
  const walk = (dir: string, level: number) => {
    if (level > depth || results.length >= 200) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (results.length >= 200) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        results.push(`${relative(root, path.join(dir, entry.name))}/`);
        walk(path.join(dir, entry.name), level + 1);
      } else {
        results.push(relative(root, path.join(dir, entry.name)));
      }
    }
  };
  walk(start, 1);
  return results.length > 0 ? results.join("\n") : "（空目录）";
}

function matchesGlob(name: string, glob?: string): boolean {
  if (!glob) return true;
  const pattern = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return pattern.test(name);
}

function searchCode(root: string, pattern: string, dirPath: string, glob?: string): string {
  const regex = new RegExp(pattern);
  const start = resolveSafePath(root, dirPath);
  const hits: string[] = [];
  const walk = (dir: string) => {
    if (hits.length >= 100) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (hits.length >= 100) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!matchesGlob(entry.name, glob)) continue;
      let text: string;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      text.split("\n").forEach((content, index) => {
        if (hits.length < 100 && regex.test(content)) {
          hits.push(`${relative(root, full)}:${index + 1}: ${content.trim().slice(0, 200)}`);
        }
      });
    }
  };
  walk(start);
  return hits.length > 0 ? hits.join("\n") : "（无匹配）";
}

/** 朴素 diff：剥出首尾公共部分，中间整块作为 -/+ 展示（仅用于审批预览） */
function previewDiff(rel: string, oldText: string, newText: string): string {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const before = a.slice(Math.max(0, start - 2), start).map((l) => `  ${l}`);
  const removed = a.slice(start, endA + 1).map((l) => `- ${l}`);
  const added = b.slice(start, endB + 1).map((l) => `+ ${l}`);
  const after = a.slice(endA + 1, endA + 3).map((l) => `  ${l}`);
  const body = [...before, ...removed, ...added, ...after].join("\n");
  const head = `--- a/${rel}\n+++ b/${rel}\n@@ -${start + 1},${endA - start + 1} +${start + 1},${endB - start + 1} @@`;
  const full = `${head}\n${body}`;
  return full.length > 4000 ? `${full.slice(0, 4000)}\n…（diff 过长已截断）` : full;
}

const READ_ONLY_COMMANDS = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "grep", "rg", "find", "which", "echo", "date"]);
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "branch", "remote", "rev-parse", "ls-files"]);

/** 只读判定：拒绝重定向、命令串联与可执行任意代码的入口（node / python / find -exec 等） */
export function isReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (/[;>]|&&|\|\||\b-exec\b|\b-delete\b/.test(trimmed)) return false;
  return trimmed.split("|").every((segment) => {
    const tokens = segment.trim().split(/\s+/);
    const first = tokens[0];
    if (!first) return false;
    if (first === "git") return READ_ONLY_GIT.has(tokens[1] ?? "");
    return READ_ONLY_COMMANDS.has(first);
  });
}

function execCommand(root: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, cwd: root, signal });
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length < MAX_COMMAND_OUTPUT) output += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => child.kill("SIGKILL"), Math.min(Math.max(timeoutMs, 1000), 600_000));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(`命令无法执行：${err.message}`);
    });
    child.on("close", (code, killedBySignal) => {
      clearTimeout(timer);
      const truncated = output.length >= MAX_COMMAND_OUTPUT ? "\n…（输出过长已截断）" : "";
      const status = killedBySignal ? `被信号 ${killedBySignal} 终止` : `退出码 ${code ?? 0}`;
      resolve(`${output}${truncated}\n[${status}]`);
    });
  });
}

export async function runTool(name: string, argsJson: string, ctx: ToolContext): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(argsJson || "{}") as Record<string, unknown>;
  } catch {
    return "工具参数不是合法 JSON";
  }
  const str = (key: string, fallback = "") => (typeof args[key] === "string" ? (args[key] as string) : fallback);

  try {
    switch (name) {
      case "fs.readFile": {
        const full = resolveSafePath(ctx.root, str("filePath"));
        if (!fs.existsSync(full)) return `文件不存在：${str("filePath")}`;
        return readTextFile(full);
      }
      case "fs.listFiles": {
        const depth = typeof args.depth === "number" ? args.depth : 2;
        return listFiles(ctx.root, str("dirPath", "."), Math.min(Math.max(depth, 1), 5));
      }
      case "fs.searchCode":
        return searchCode(ctx.root, str("pattern"), str("dirPath", "."), str("glob") || undefined);
      case "fs.writeFile": {
        const filePath = str("filePath");
        const newContent = str("newContent");
        const full = resolveSafePath(ctx.root, filePath);
        const rel = relative(ctx.root, full);
        const oldContent = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
        if (oldContent === newContent) return `文件内容未变化：${rel}`;
        const reason = str("reason");
        const approved = await ctx.approve({
          title: `写入文件 ${rel}${reason ? `（${reason}）` : ""}`,
          detail: previewDiff(rel, oldContent, newContent)
        });
        if (!approved) return `用户拒绝写入 ${rel}`;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const tmp = `${full}.ocira-tmp`;
        fs.writeFileSync(tmp, newContent, "utf8");
        fs.renameSync(tmp, full);
        return `已写入 ${rel}（${Buffer.byteLength(newContent)} 字节）`;
      }
      case "pty.execCommand": {
        const command = str("command");
        if (!command) return "缺少 command 参数";
        const readOnly = isReadOnlyCommand(command);
        if (!readOnly && !ctx.autoApprove) {
          const approved = await ctx.approve({ title: `执行命令`, detail: command });
          if (!approved) return `用户拒绝执行：${command}`;
        }
        const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 120_000;
        return await execCommand(ctx.root, command, timeoutMs, ctx.signal);
      }
      default:
        return `未知工具：${name}`;
    }
  } catch (err) {
    return `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
  }
}
