import path from "node:path";
import { engineSettings } from "../system/settings.js";

/**
 * 审批策略（设置页「构成 → 审批」）：
 * - always：所有工具动作都要人工确认；
 * - by-risk：只读命令与用户配置的免审前缀 / 可写路径自动放行，其余按风险询问；
 * - never：全部自动放行（仍然写 approvals 审计并广播 approval.resolved）。
 * 自动放行只影响「是否需要人点」，不改变沙箱档位与写盘前的丢失更新校验。
 */

const SAFE_READONLY_PREFIXES = [
  "ls", "pwd", "cat ", "head ", "tail ", "grep ", "rg ",
  "git status", "git log", "git diff", "git branch",
  "node -v", "pnpm -v", "npm -v", "tsc --noEmit"
];

/** 单条只读命令检查：含管道 / 重定向 / 命令替换 / 换行的一律不算只读 */
function isSingleSafeReadOnlyCommand(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed || /[;&|><`$\n\r]/.test(trimmed)) return false;
  return SAFE_READONLY_PREFIXES.some((prefix) => {
    const p = prefix.trim();
    return trimmed === p || trimmed.startsWith(`${p} `);
  });
}

/** 只读命令白名单：允许纯只读命令通过 && 串联，其余管道 / 重定向 / 命令替换一律不算只读 */
export function isSafeReadOnlyCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  const segments = trimmed.split("&&");
  return segments.every((segment) => isSingleSafeReadOnlyCommand(segment));
}

function matchesCommandPrefix(command: string, prefixes: string[]): boolean {
  const trimmed = command.trim();
  return prefixes.some((prefix) => {
    const p = prefix.trim();
    return p.length > 0 && (trimmed === p || trimmed.startsWith(p));
  });
}

/** 免审可写路径：支持精确匹配、目录前缀（以 / 结尾）与简单通配（*） */
export function isAllowedWritePath(filePath: string, allowed: string[]): boolean {
  if (allowed.length === 0) return false;
  const target = path.normalize(filePath).replace(/^\.\//, "");
  return allowed.some((raw) => {
    const entry = path.normalize(raw.trim()).replace(/^\.\//, "");
    if (!entry) return false;
    if (entry.endsWith("/")) return target === entry.slice(0, -1) || target.startsWith(entry);
    if (entry.includes("*")) {
      const pattern = new RegExp(`^${entry.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      return pattern.test(target);
    }
    return target === entry;
  });
}

export interface ApprovalOutcome {
  decision: "ask" | "allow";
  /** 审计用：为什么自动放行 / 为什么需要人工确认 */
  reason: string;
}

/** 电脑操控、计划审查等动作不受“从不询问”策略影响，必须人工确认。 */
export function isForcedManualApproval(actionType: string): boolean {
  return actionType.startsWith("computer.") || actionType === "plan.review" || actionType === "terminal.complete";
}

export function decideApproval(params: {
  actionType: "pty.execCommand" | "fs.writeFile" | "terminal.input" | "mcp.tool";
  riskLevel: "medium" | "high";
  command?: string;
  filePath?: string;
}): ApprovalOutcome {
  const { approval, sandbox } = engineSettings.get();
  if (approval.policy === "always") return { decision: "ask", reason: "审批策略：全部询问" };
  if (approval.policy === "never") return { decision: "allow", reason: "审批策略：从不询问" };
  if (sandbox.mode === "full-access") return { decision: "allow", reason: "权限档位：完全访问" };

  // 向 worker 的 PTY 注入按键 / 指令：没有只读白名单可用，by-risk 下一律询问
  if (params.actionType === "terminal.input") {
    return { decision: "ask", reason: "向 worker 终端注入指令" };
  }

  if (params.actionType === "mcp.tool") {
    return params.riskLevel === "medium"
      ? { decision: "allow", reason: "MCP 只读工具（由 Server annotations 声明）" }
      : { decision: "ask", reason: "MCP/插件工具可能产生外部副作用" };
  }

  if (params.actionType === "pty.execCommand") {
    const command = params.command ?? "";
    if (isSafeReadOnlyCommand(command)) return { decision: "allow", reason: "只读命令白名单" };
    if (matchesCommandPrefix(command, approval.allowedCommandPrefixes)) {
      return { decision: "allow", reason: "命中免审命令前缀" };
    }
    return { decision: "ask", reason: "非只读命令" };
  }

  if (params.filePath && isAllowedWritePath(params.filePath, approval.allowedWritePaths)) {
    return { decision: "allow", reason: "命中免审可写路径" };
  }
  return { decision: "ask", reason: "文件写入" };
}
