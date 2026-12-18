import path from "node:path";
import { engineSettings } from "../system/settings.js";

type Segment = readonly string[];

/** Recognize only literal argument words and conjunctions, not general shell
 * syntax. Quotes, wrappers and expansions remain eligible for manual review,
 * never a textual prefix match. This is not a process or filesystem sandbox. */
function literalSegments(command: string): Segment[] | undefined {
  const parts = command.split("&&");
  if (parts.length > 32) return;
  const segments: Segment[] = [];
  for (const part of parts) {
    const candidate = part.replace(/^[ \t]+|[ \t]+$/g, "");
    if (!candidate || !/^[A-Za-z0-9_.,:/+%=\- \t]+$/.test(candidate) || /[\r\n]/.test(part)) return;
    segments.push(candidate.split(/[ \t]+/));
  }
  return segments;
}

function safeOptions(args: Segment, options: RegExp): boolean {
  let positional = false;
  return args.every((arg) => {
    if (arg === "--") { positional = true; return true; }
    return positional || !arg.startsWith("-") || options.test(arg);
  });
}

function readOnlySegment(words: Segment): boolean {
  const [cmd, ...args] = words;
  switch (cmd) {
    case "pwd": return args.length === 0 || (args.length === 1 && /^-[LP]$/.test(args[0]));
    case "ls": return safeOptions(args, /^-[laA1hRdFSturiQs]+$/);
    case "cat": return safeOptions(args, /^-[nbsETv]+$/);
    case "head": case "tail": return safeOptions(args, /^(?:-n|-c|-[0-9]+)$/);
    case "grep": return safeOptions(args, /^-[irlLncFExowHvqs]+$/);
    case "rg": return safeOptions(args, /^(?:-[irlLncFowvqs]+|--hidden|--no-ignore|--files|--line-number|--ignore-case)$/);
    case "node": case "pnpm": case "npm":
      return args.length === 1 && /^(?:-v|--version)$/.test(args[0]);
    case "git": {
      const [sub, ...rest] = args;
      switch (sub) {
        case "status": return safeOptions(rest, /^(?:-[sbuno]+|--short|--branch|--porcelain(?:=v?[12])?|--untracked-files(?:=(?:no|normal|all))?)$/);
        case "log": return safeOptions(rest, /^(?:-[0-9]+|--oneline|--graph|--all|--decorate|--stat|--name-only|--name-status|--no-merges|--max-count=[0-9]+)$/);
        case "diff": return safeOptions(rest, /^(?:--stat|--shortstat|--numstat|--name-only|--name-status|--check|--cached|--staged|--no-ext-diff|--no-textconv)$/);
        case "branch": // Positional arguments can create a branch; default to asking.
          return rest.every(arg => /^(?:--show-current|--list|--all|--remotes|-[alrv]+)$/.test(arg));
        default: return false;
      }
    }
    default: return false;
  }
}

export function isSafeReadOnlyCommand(command: string): boolean {
  return literalSegments(command)?.every(readOnlySegment) ?? false;
}

function rulesAllowCommand(command: string, prefixes: readonly string[]): boolean {
  const segments = literalSegments(command);
  if (!segments) return false;
  const patterns = prefixes.flatMap(prefix => { const parsed = literalSegments(prefix); return parsed?.length === 1 ? parsed : []; });
  return segments.every(segment => readOnlySegment(segment) ||
    patterns.some(pattern => pattern.length <= segment.length && pattern.every((word, i) => segment[i] === word)));
}

/** Relative to the actual, validated workspace root. Directory rules and
 * globs never authorize the root itself or a sibling directory. A single '*'
 * stays within one component; use a directory rule to include descendants. */
export function isAllowedWritePath(filePath: string, allowed: readonly string[]): boolean {
  const relative = (value: string) => {
    const raw = process.platform === "win32" ? value.replaceAll("\\", "/") : value;
    if (!raw || /[\x00-\x1f\x7f\\:]/.test(raw) || path.posix.isAbsolute(raw)) return;
    const clean = path.posix.normalize(raw).replace(/^\.\//, "");
    if (clean === "." || clean === ".." || clean.startsWith("../")) return;
    return clean;
  };
  const target = relative(filePath);
  if (!target) return false;
  const escape = (value: string) => value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return allowed.some(raw => {
    const entry = relative(raw.trim());
    if (!entry) return false;
    if (entry.endsWith("/")) return target.startsWith(entry) && target.length > entry.length;
    if (!entry.includes("*")) return entry === target;
    return new RegExp("^" + entry.split("*").map(escape).join("[^/]*") + "$").test(target);
  });
}

export interface ApprovalOutcome {
  decision: "deny" | "ask" | "allow";
  reason: string;
}

export function isForcedManualApproval(actionType: string): boolean {
  return actionType.startsWith("computer.") || actionType === "plan.review" || actionType === "terminal.complete";
}

const READ_ONLY_WRITE_DENIED = "当前工作区为只读模式，文件写入已阻止。不能通过审批扩大写入权限。";

export function readOnlyWriteDenial(): string | undefined {
  return engineSettings.get().sandbox.mode === "read-only"
    ? READ_ONLY_WRITE_DENIED
    : undefined;
}

export function decideApproval(params: {
  actionType: string;
  command?: string;
  /** Supplied by the host from the resolved path, never raw model aliases. */
  filePath?: string;
  /** Server metadata is not authorization unless passed through the MCP adapter. */
  readOnlyMcp?: boolean;
  requireHuman?: boolean;
}): ApprovalOutcome {
  const { approval, sandbox } = engineSettings.get();
  if (sandbox.mode === "read-only" && params.actionType === "fs.writeFile") {
    return { decision: "deny", reason: READ_ONLY_WRITE_DENIED };
  }
  if (params.requireHuman || isForcedManualApproval(params.actionType)) {
    return { decision: "ask", reason: "该操作或自动任务要求人工审批" };
  }
  if (!["pty.execCommand", "fs.writeFile", "mcp.tool", "terminal.input"].includes(params.actionType)) {
    return { decision: "ask", reason: "未知动作，未授权自动运行" };
  }
  if (approval.policy === "always") return { decision: "ask", reason: "审批策略：全部询问" };
  if (approval.policy === "never") return { decision: "allow", reason: "审批策略：从不询问（保留沙箱限制）" };

  switch (params.actionType) {
    case "pty.execCommand": {
      const command = params.command ?? "";
      if (isSafeReadOnlyCommand(command)) return { decision: "allow", reason: "已识别的只读命令" };
      if (rulesAllowCommand(command, approval.allowedCommandPrefixes)) {
        return { decision: "allow", reason: "每段命令均命中只读或完整参数前缀规则" };
      }
      return { decision: "ask", reason: "命令或语法未命中免审规则" };
    }
    case "fs.writeFile": return params.filePath && isAllowedWritePath(params.filePath, approval.allowedWritePaths)
      ? { decision: "allow", reason: "命中工作区相对路径免审规则" } : { decision: "ask", reason: "文件写入" };
    case "mcp.tool": return params.readOnlyMcp
      ? { decision: "allow", reason: "MCP 工具声明只读且未声明破坏性" }
      : { decision: "ask", reason: "MCP/插件工具可能产生外部副作用" };
    case "terminal.input": return { decision: "ask", reason: "向 worker 终端注入指令" };
    default: return { decision: "ask", reason: "未知动作，未授权自动运行" };
  }
}
