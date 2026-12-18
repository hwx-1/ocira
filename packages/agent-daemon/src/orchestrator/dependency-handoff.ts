import { createHash } from "node:crypto";
import type { DagExecutionPlan } from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool, WORKSPACE_WRITE_PATH_DENIED } from "../sandbox/workspace-write-path.js";

export interface ToolLedgerEntry {
  toolName: string;
  /** Display-only target; never raw tool stdout. */
  target?: string;
  status: "ok" | "error" | "rejected" | "pending";
  /** Locally observed evidence, not a claim taken from assistant prose. */
  evidence?: "source-read" | "validation-command";
  checkKey?: string;
  executionBlocked?: boolean;
  workspaceWritePathDenied?: boolean;
  workspaceWriteApplied?: boolean;
}

export interface DependencyHandoff {
  id: string;
  title: string;
  deliverable?: string;
  receipts?: readonly ToolLedgerEntry[];
  verification?: "command" | "static";
}

const normalizeName = (name: string) => name.replaceAll("_", ".");
const CHECK_COMMAND = /^(?:npm|pnpm|yarn|bun)(?:\s+(?:--(?:filter[=\s]\S+|silent|quiet)|-[wq]))*\s+(?:run\s+)?(?:test(?=[:\s]|$)|lint(?=[:\s]|$)|typecheck(?=[:\s]|$)|check(?=[:\s]|$)|build(?=[:\s]|$)|exec\s+(?:tsc|vitest|jest|eslint)\b|(?:vitest|jest|tsc|eslint)\b)|^(?:npx|bunx)\s+(?:--no-install\s+)?(?:tsc|vitest|jest|eslint|biome)\b|^(?:\.\/node_modules\/\.bin\/)?(?:tsc|vitest|jest|eslint|pytest|swiftlint)\b|^(?:python(?:3|\.\d+)?\s+-m\s+(?:pytest|unittest|mypy|ruff)\b|(?:cargo|go)\s+(?:test|check|build|vet|clippy)\b|swift\s+(?:test|build)\b|xcodebuild\s+.*\b(?:build|test|build-for-testing)\b|git\s+diff\b.*\s--check\b|(?:make|just)\s+(?:test|check|lint|build)\b)/i;

/** Reject trivial shell success masks and arbitrary commands as verification evidence. */
export function isValidationCommand(command?: string): boolean {
  return Boolean(command && !/[\r\n;&|<>`]|\$\(/u.test(command) &&
    !/(?:^|\s)(?:--(?:help|version|listTests|list|showConfig|init|dry-run|noEmitOnError=false)(?:\s|$|=)|-h(?:\s|$))/iu.test(command) &&
    CHECK_COMMAND.test(command.trim()));
}

export function toolTargetFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ["command", "filePath", "path", "dirPath", "query", "pattern", "url", "jobId"]) {
    const item = record[key];
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return undefined;
}

const clean = (value: string) => value.replace(/[\u0000-\u001F\u007F]/gu, " ").trim();
const sourceReads = new Set(["fs.readFile", "git.fileDiff", "git.diff"]);
const BAD_STATUS = new Set(["rejected", "denied", "conflict", "cancelled", "failed", "terminated", "killed", "interrupted"]);
export function classifyToolReceipt(toolName: string, target: string | undefined, result: unknown, trackedJobCommand?: string): ToolLedgerEntry {
  const name = normalizeName(toolName);
  const obj = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
  const statusLabel = String(obj?.status ?? "");
  const exit = typeof obj?.exitCode === "number" && Number.isFinite(obj.exitCode) ? obj.exitCode : undefined;
  const rejected = statusLabel === "rejected";
  const failed = Boolean(obj?.isError || typeof obj?.error === "string" ||
    (exit !== undefined && exit !== 0) || BAD_STATUS.has(statusLabel));
  const isJob = name === "job.output" || name === "job.status";
  const pending = statusLabel === "running" || statusLabel === "terminating" ||
    ((name === "pty.execCommand" || isJob) && exit === undefined && !failed);
  const status = rejected ? "rejected" : failed ? "error" : pending ? "pending" : "ok";
  const command = name === "pty.execCommand" ? target : isJob ? trackedJobCommand : undefined;
  const marker = isValidationCommand(command)
    ? "validation-command"
    : sourceReads.has(name) && status === "ok" && target && typeof (obj?.content ?? obj?.diff ?? result) === "string"
      ? "source-read" : undefined;
  const executionBlocked = marker === "validation-command" && (status === "rejected" ||
    exit === -1 || exit === 126 || exit === 127 || BAD_STATUS.has(statusLabel) && statusLabel !== "failed" ||
    (status === "error" && exit === undefined));
  const checkKey = command && marker === "validation-command"
    ? createHash("sha256").update(command).digest("hex") : undefined;
  const visibleTarget = target ? clean(target).slice(0, 120) : undefined;
  // Do not forward command arguments, search queries or URLs to other workers:
  // these may contain credentials. A known validation runner is enough for a downstream check.
  const sanitized = command
    ? (marker === "validation-command" ? command.match(/^[-./\w]+/u)?.[0] : undefined)
    : /^(?:fs\.(?:readFile|editFile|writeFile|listDir)|git\.fileDiff)$/u.test(name) ? visibleTarget : undefined;
  const workspaceWrite = isWorkspaceWriteTool(name);
  const workspaceWritePathDenied = failed && workspaceWrite && obj?.code === WORKSPACE_WRITE_PATH_DENIED;
  const workspaceWriteApplied = workspaceWrite && obj?.externalOutput !== true && status === "ok" && statusLabel === "applied";
  return { toolName, ...(sanitized && !workspaceWritePathDenied && obj?.externalOutput !== true ? { target: sanitized } : {}), status, ...(marker ? { evidence: marker } : {}),
    ...(checkKey ? { checkKey } : {}), ...(executionBlocked ? { executionBlocked: true } : {}),
    ...(workspaceWritePathDenied ? { workspaceWritePathDenied: true } : {}),
    ...(workspaceWriteApplied ? { workspaceWriteApplied: true } : {}) };
}

export function validateDagDependencies(plan: DagExecutionPlan): void {
  const graph = new Map<string, readonly string[]>();
  for (const node of plan.nodes) {
    if (!/^[A-Za-z0-9_\-]{1,60}$/u.test(node.id) || /^(?:r\d+_|planner$|summary$|orchestrator-|fix_|reverify|delivery_retry$)/iu.test(node.id)) {
      throw new Error(`执行计划节点 ID 无效或为系统保留：${clean(node.id).slice(0, 60)}`);
    }
    if (graph.has(node.id)) throw new Error(`执行计划包含重复节点：${node.id}`);
    if (new Set(node.dependsOn).size !== node.dependsOn.length) throw new Error(`执行计划节点 ${node.id} 包含重复依赖`);
    graph.set(node.id, node.dependsOn);
  }
  for (const [id, dependencies] of graph) {
    for (const dep of dependencies) {
      if (!graph.has(dep)) throw new Error(`执行计划节点 ${id} 依赖不存在的节点：${clean(dep).slice(0, 60)}`);
    }
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const walk = (id: string) => {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error(`执行计划包含循环依赖，涉及节点：${id}`);
    visiting.add(id);
    for (const dep of graph.get(id) ?? []) walk(dep);
    visiting.delete(id);
    done.add(id);
  };
  for (const id of graph.keys()) walk(id);
}

const MAX_DEPENDENCY_CONTEXT = 8_000;
export const excerptHandoff = (text: string, limit: number) => text.length <= limit ? text :
  `${text.slice(0, Math.floor(limit / 2) - 12)}\n…已节选…\n${text.slice(-Math.floor(limit / 2))}`;

/** Deterministic, bounded, one entry per direct upstream. No extra model round. */
export function formatDependencyHandoffs(records: readonly DependencyHandoff[]): string {
  if (records.length === 0) return "";
  const unique = [...new Map(records.map((record) => [record.id, record])).values()].slice(0, 12);
  const budget = Math.min(2_250, Math.floor((MAX_DEPENDENCY_CONTEXT - 32) / unique.length));
  return unique.map((record) => {
    const title = `【前置节点 ${clean(record.id).slice(0, 64)}：${clean(record.title).slice(0, 96)}】`;
    const verification = record.verification === "command" ? "\n检查证据：已观察到验证命令成功退出。"
      : record.verification === "static" ? "\n检查证据：已观察到源码读取，仅为静态核查。" : "";
    const useful = (record.receipts ?? []).filter((r) => r.evidence || /^fs[_.](?:writeFile|editFile)$/u.test(r.toolName));
    const labels = [...new Set(useful.map(({ toolName, target, status }) =>
      `${clean(toolName).slice(0, 28)}${target ? `(${clean(target).slice(0, 72)})` : ""}=${status}`
    ))].slice(-9).join("、");
    const receipts = labels ? `\n实际工具回执：${excerptHandoff(labels, Math.max(40, Math.floor(budget * .32)))}` : "";
    const remaining = Math.max(40, budget - title.length - verification.length - receipts.length - 18);
    const delivery = excerptHandoff(record.deliverable?.trim() || "无文本交接。", remaining);
    return `${title}${verification}${receipts}\n节点结论（仅供参考）：\n${delivery}`;
  }).join("\n\n");
}

const STATUS_LINE = /^(?:\s*(?:\*\*)?)\[(VERIFY_PASSED|VERIFY_FAILED)\](?:\*\*)?(?:$|[\s:：])/u;
const STATIC_ONLY = /(?:仅|只做|只进行)(?:做|进行)?(?:静态|源码审查|代码审查)|(?:静态(?:核[查验]|审[核查计]|分析)|只读审查)(?:为主|即可|，不运行|，无需构建)|\bstatic[- ](?:only|review|analysis)\b|\bread[- ]only (?:audit|review)\b/iu;

/** Evidence gates command-based verification but never asserts the test suite is exhaustive. */
export function assessVerification(result: string, instruction: string, entries: readonly ToolLedgerEntry[]): {
  passed: boolean; evidence?: "command" | "static"; recoverableFailure?: boolean; reason?: string;
} {
  const line = result.trim().split("\n").at(-1) ?? "";
  const marker = STATUS_LINE.exec(line.trim())?.[1];
  const checks = entries.filter((entry) => entry.evidence === "validation-command");
  let lastDeniedWrite = -1;
  let correctedWrite = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.workspaceWritePathDenied) {
      lastDeniedWrite = index;
      correctedWrite = -1;
    } else if (lastDeniedWrite >= 0 && entry.workspaceWriteApplied) {
      correctedWrite = index;
    }
  }
  if (lastDeniedWrite >= 0 && correctedWrite < 0) {
    return {
      passed: false,
      reason: "验证文件写入被工作区路径限制拒绝。若任务允许，改用本节点允许的工作区内相对路径并重新验证",
      recoverableFailure: false
    };
  }
  const checksAfterCorrection = correctedWrite < 0 ? checks : entries.slice(correctedWrite + 1)
    .filter((entry) => entry.evidence === "validation-command");
  const checkedAfterCorrection = checksAfterCorrection.some((entry) => entry.status === "ok");
  if (correctedWrite >= 0 && checksAfterCorrection.length === 0) {
    return { passed: false, reason: "已改用工作区内路径写入验证文件，但未观察到写入后的验证命令", recoverableFailure: false };
  }
  const latestChecks = new Map(checks.map((entry) => [entry.checkKey ?? entry.target, entry]));
  const hadFailures = [...latestChecks.values()].some((entry) => entry.status === "error" && !entry.executionBlocked);
  const outstanding = [...latestChecks.values()].some((entry) => entry.status === "rejected" || entry.status === "pending" || entry.executionBlocked);
  if (marker === "VERIFY_FAILED") {
    return {
      passed: false, reason: hadFailures ? "验证命令失败" : "报告验证失败，但未观察到对应的失败命令",
      recoverableFailure: hadFailures && !outstanding &&
        checksAfterCorrection.some((entry) => entry.status === "error" && !entry.executionBlocked)
    };
  }
  if (marker !== "VERIFY_PASSED") return { passed: false, reason: "缺少独立的验证结果标记" };
  if (checkedAfterCorrection && !hadFailures && !outstanding) return { passed: true, evidence: "command" };
  if (latestChecks.size === 0 && STATIC_ONLY.test(instruction) && entries.some((entry) => entry.evidence === "source-read") &&
    !entries.some((entry) => entry.status !== "ok" || /^(?:fs[_.](?:editFile|writeFile)|pty[_.]execCommand)$/u.test(entry.toolName))) {
    return { passed: true, evidence: "static" };
  }
  return { passed: false, reason: "没有观察到通过的验证命令或符合要求的静态检查" };
}
