import path from "node:path";
import type { ApprovalPolicy, EngineSettings } from "@myagent/protocol-sdk";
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

export type ApprovalOutcome =
  | { decision: "allow"; reason: string; policy: "local-auto" | "workspace-auto" | "by-risk" | "never" }
  | { decision: "deny" | "ask"; reason: string };

export function isForcedManualApproval(actionType: string): boolean {
  return actionType.startsWith("computer.") || actionType === "plan.review" || actionType === "terminal.complete";
}

/** 「完全访问」档位本身就是免逐项确认（对齐 Codex 的完全访问），不要求审批策略
 * 也恰好是 local-auto：旧版本保存过的「完全访问 + 按风险 / 工作区自动」按完全访问
 * 生效。显式「全部询问」仍逐项确认；显式「从不询问」保持原有的宽松语义。 */
export function effectiveApprovalPolicy({ sandbox, approval }: Pick<EngineSettings, "sandbox" | "approval">): ApprovalPolicy {
  return sandbox.mode === "full-access" && (approval.policy === "by-risk" || approval.policy === "workspace-auto")
    ? "local-auto"
    : approval.policy;
}

/** Settings resolution has already distinguished legacy presets from custom policies. */
export function fullAccessAutoApproval(settings: Pick<EngineSettings, "sandbox" | "approval">): boolean {
  return settings.sandbox.mode === "full-access" && effectiveApprovalPolicy(settings) === "local-auto";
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
  /** Out-of-band trusted host provenance; never inferred from a plugin action name. */
  localOrigin?: "shell" | "file";
  /** Captured separately by the trusted terminal adapter for this launch. */
  shellConfined?: boolean;
  externalOutput?: boolean;
}): ApprovalOutcome {
  const settings = engineSettings.get();
  const { approval, sandbox } = settings;
  const policy = effectiveApprovalPolicy(settings);
  if (sandbox.mode === "read-only" && params.actionType === "fs.writeFile") {
    return { decision: "deny", reason: READ_ONLY_WRITE_DENIED };
  }
  if (params.requireHuman || isForcedManualApproval(params.actionType)) {
    return { decision: "ask", reason: "该操作或自动任务要求人工审批" };
  }
  if (!["pty.execCommand", "fs.writeFile", "mcp.tool", "terminal.input"].includes(params.actionType)) {
    return { decision: "ask", reason: "未知动作，未授权自动运行" };
  }
  if (params.externalOutput && !(fullAccessAutoApproval(settings) &&
      params.localOrigin === "file" && params.actionType === "fs.writeFile")) {
    return { decision: "ask", reason: "工作区之外的新建文件需本机单次授权" };
  }
  if (policy === "always") return { decision: "ask", reason: "审批策略：全部询问" };
  if (policy === "never") return { decision: "allow", reason: "审批策略：从不询问（保留沙箱限制）", policy: "never" };

  const localShell = params.localOrigin === "shell" && params.actionType === "pty.execCommand";
  const localFile = params.localOrigin === "file" && params.actionType === "fs.writeFile";
  if (fullAccessAutoApproval(settings) && (localShell || localFile)) {
    return { decision: "allow", reason: "完全访问：本机终端和文件操作免逐项确认", policy: "local-auto" };
  }
  if (policy === "workspace-auto" && sandbox.mode === "workspace-write" &&
      (localFile || localShell && params.shellConfined)) {
    return { decision: "allow", reason: "工作区预设：在授权边界内执行", policy: "workspace-auto" };
  }
  if (policy === "workspace-auto" && sandbox.mode === "workspace-write" && localShell) {
    return { decision: "ask", reason: "缺少可核验的系统终端隔离，需要本次人工审批" };
  }

  switch (params.actionType) {
    case "pty.execCommand": {
      const command = params.command ?? "";
      if (isSafeReadOnlyCommand(command)) return { decision: "allow", reason: "已识别的只读命令", policy: "by-risk" };
      if (rulesAllowCommand(command, approval.allowedCommandPrefixes)) {
        return { decision: "allow", reason: "每段命令均命中只读或完整参数前缀规则", policy: "by-risk" };
      }
      return { decision: "ask", reason: "命令或语法未命中免审规则" };
    }
    case "fs.writeFile": return params.filePath && isAllowedWritePath(params.filePath, approval.allowedWritePaths)
      ? { decision: "allow", reason: "命中工作区相对路径免审规则", policy: "by-risk" } : { decision: "ask", reason: "文件写入" };
    case "mcp.tool": return params.readOnlyMcp
      ? { decision: "allow", reason: "MCP 工具声明只读且未声明破坏性", policy: "by-risk" }
      : { decision: "ask", reason: "MCP/插件工具可能产生外部副作用" };
    case "terminal.input": return { decision: "ask", reason: "向 worker 终端注入指令" };
    default: return { decision: "ask", reason: "未知动作，未授权自动运行" };
  }
}
