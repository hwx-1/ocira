import { createHash } from "node:crypto";
import type { DagExecutionPlan } from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool, WORKSPACE_WRITE_PATH_DENIED } from "../sandbox/workspace-write-path.js";
import { denialReason, type FileIssue } from "../delivery/decision.js";
import { describeTerminalIssue, evaluateOperation, latestTerminals, observeTerminal, operationProblems,
  type TerminalObservation } from "./operation-evidence.js";
import { operationVerification } from "../intent/terminal-request.js";

export interface ToolLedgerEntry {
  toolName: string;
  /** Display-only target; never raw tool stdout. */
  target?: string;
  status: "ok" | "error" | "rejected" | "pending";
  /** Locally observed evidence, not a claim taken from assistant prose. */
  evidence?: "source-read" | "validation-command";
  terminal?: TerminalObservation;
  checkKey?: string;
  executionBlocked?: boolean;
  workspaceWritePathDenied?: boolean;
  workspaceWriteApplied?: boolean;
  fileIssue?: FileIssue;
}

export interface DependencyHandoff {
  id: string;
  title: string;
  deliverable?: string;
  receipts?: readonly ToolLedgerEntry[];
  verification?: "command" | "static" | "operation";
}

const normalizeName = (name: string) => name.replaceAll("_", ".");
const ENV_ASSIGNMENT_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"$`\\]*"|[^\s"'`$;&|<>]+)\s+)+/u;
// Only discard a leading PATH setup, never the command's exit status or a trailing shell list.
const PATH_SETUP = /^(?:export[ \t]+)?PATH=("?)(?:\$HOME|\$NVM_DIR|~)?\/[\w./+-]+:\$PATH\1[ \t]*(?:;|&&|\r?\n)[ \t]*/u;
const SAFE_CD_SEGMENT = /^cd\s+(?:--\s+)?(?:'[^'\r\n;&|<>`$]+'|"[^"\r\n;&|<>`$]+"|[^\s'"\r\n;&|<>`$]+)$/u;
const TRAILING_STDERR_REDIRECT = /(?:\s+(?:2>&1|1>&2))+$/u;
const PKG_MANAGER_FLAGS = "(?:--(?:filter(?:=|\\s+)\\S+|dir(?:=|\\s+)\\S+|prefix(?:=|\\s+)\\S+|cwd(?:=|\\s+)\\S+|workspace(?:=|\\s+)\\S+|silent|quiet|recursive)|-[CF](?:\\s+\\S+)?|-[wqr])";
const CHECK_RUNNER_BIN = "(?:tsc|vue-tsc|svelte-check|vitest|jest|eslint|biome|oxlint|mocha|ava|playwright|cypress|prettier|pytest|mypy|ruff|flake8|pylint|pyright|swiftlint)";
const NODE_TEST = String.raw`(?:node(?:\s+--import(?:=|\s+)tsx)?|tsx)\s+--test(?=\s|$)`;
const CHECK_COMMAND = new RegExp(
  [
    // npm / pnpm / yarn / bun scripts & exec
    `^(?:npm|pnpm|yarn|bun)(?:\\s+${PKG_MANAGER_FLAGS})*\\s+(?:run\\s+)?(?:(?:[\\w.-]+:)?(?:test|lint|typecheck|type-check|check|build|verify|smoke|format:check)(?=[:\\s]|$)|exec\\s+(?:${CHECK_RUNNER_BIN}\\b|${NODE_TEST}|astro\\s+check\\b)|dlx\\s+${CHECK_RUNNER_BIN}\\b|${CHECK_RUNNER_BIN}\\b)`,
    // npx / bunx / pnpx
    `^(?:npx|bunx|pnpx)\\s+(?:--(?:no-install|yes)\\s+|-[yn]\\s+)*(?:${CHECK_RUNNER_BIN}\\b|${NODE_TEST}|astro\\s+check\\b)`,
    // Direct test / lint / typecheck binaries
    `^(?:\\.\\/node_modules\\/\\.bin\\/)?${CHECK_RUNNER_BIN}\\b`,
    // Node / tsx / Deno built-in test & check runners
    `^${NODE_TEST}`,
    `^deno\\s+(?:test|check|lint)\\b`,
    // Python / Rust / Go / Swift / Xcode / JVM / .NET / Dart / Make / Git
    `^python(?:3|\\.\\d+)?\\s+-m\\s+(?:pytest|unittest|mypy|ruff|flake8|py_compile|compileall)\\b`,
    `^(?:cargo|go)\\s+(?:test|check|build|vet|clippy)\\b`,
    `^swift\\s+(?:test|build)\\b`,
    `^xcodebuild\\s+.*\\b(?:build|test|build-for-testing)\\b`,
    `^git\\s+diff\\b.*\\s--check\\b`,
    `^(?:make|just)\\s+(?:test|check|lint|build|verify)\\b`,
    `^(?:(?:\\.\\/)?gradlew?|mvn|\\.\\/mvnw)\\s+(?:test|check|verify|compile|build)\\b`,
    `^(?:dotnet|flutter|dart)\\s+(?:test|build|analyze)\\b`
  ].join("|"),
  "i"
);

function validationSegmentRunner(rawSegment: string): string | undefined {
  const cleaned = rawSegment.trim().replace(TRAILING_STDERR_REDIRECT, "").trim();
  if (!cleaned) return undefined;
  if (/[<>|;`\r\n]|\$\(/u.test(cleaned)) return undefined;
  if (/(?:^|\s)(?:--(?:help|version|listTests|list|showConfig|init|dry-run|noEmitOnError=false)(?:\s|$|=)|-h(?:\s|$))/iu.test(cleaned)) {
    return undefined;
  }
  const withoutEnv = cleaned.replace(ENV_ASSIGNMENT_PREFIX, "").trim();
  return CHECK_COMMAND.test(withoutEnv) ? withoutEnv.match(/^[-./\w]+(?=\s|$)/u)?.[0] : undefined;
}

/**
 * Reject trivial shell success masks (`|| true`, `;`, pipelines) and arbitrary commands as verification evidence,
 * while accepting real-world `&&`-chained validation commands, leading `cd <dir>`, env prefixes, and safe `2>&1`.
 */
export function validationRunner(command?: string): string | undefined {
  if (!command) return undefined;
  const trimmed = command.trim().replace(PATH_SETUP, "");
  if (!trimmed) return undefined;
  // Disallow newlines, semicolons, OR-chains, pipes, backticks, subshells, and background `&` (only `&&` allowed).
  if (/[\r\n;|`]|\$\(|\|\||(?<![&>])&(?!&)/u.test(trimmed)) return undefined;
  const segments = trimmed.split(/\s*&&\s*/u).map((s) => s.trim());
  if (segments.some((s) => !s)) return undefined;
  let runner: string | undefined;
  for (const segment of segments) {
    if (SAFE_CD_SEGMENT.test(segment)) continue;
    const current = validationSegmentRunner(segment);
    if (!current) return undefined;
    runner ??= current;
  }
  return runner;
}

export function isValidationCommand(command?: string): boolean {
  return validationRunner(command) !== undefined;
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
  const batch = name === "fs.readFiles";
  const files = batch && Array.isArray(obj?.files) ? obj.files : [];
  // Never attest a partial/failed batch as a successful static verification.
  const completeBatch = files.length > 0 && files.every(file =>
    file && typeof file.filePath === "string" && typeof file.content === "string" && !("error" in file));
  if (completeBatch) target = files.map(file => (file.root ? file.root + "/" : "") + file.filePath).join(", ");
  const failed = Boolean((batch && !completeBatch) || obj?.isError || typeof obj?.error === "string" ||
    (exit !== undefined && exit !== 0) || BAD_STATUS.has(statusLabel));
  const isJob = name === "job.output" || name === "job.status";
  const pending = statusLabel === "running" || statusLabel === "terminating" ||
    ((name === "pty.execCommand" || isJob) && exit === undefined && !failed);
  const status = rejected ? "rejected" : failed ? "error" : pending ? "pending" : "ok";
  const command = name === "pty.execCommand" ? obj?.code === "ALREADY_DISPATCHED" ? undefined : target
    : isJob ? trackedJobCommand : undefined;
  const runner = validationRunner(command);
  const marker = runner
    ? "validation-command"
    : status === "ok" && target && (completeBatch || sourceReads.has(name) && typeof (obj?.content ?? obj?.diff ?? result) === "string")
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
    ? runner
    : /^(?:fs\.(?:readFiles?|editFile|writeFile|listDir)|git\.fileDiff)$/u.test(name) ? visibleTarget : undefined;
  const workspaceWrite = isWorkspaceWriteTool(name);
  const workspaceWritePathDenied = failed && workspaceWrite && obj?.code === WORKSPACE_WRITE_PATH_DENIED;
  const fileIssue = !workspaceWrite || obj?.externalOutput === true || workspaceWritePathDenied ? undefined :
    rejected ? "user_rejected" : obj?.code === "WRITE_UNKNOWN" ? "write_unknown" :
      statusLabel === "denied" && typeof obj?.code === "string" ? denialReason(obj.code) : undefined;
  const workspaceWriteApplied = workspaceWrite && obj?.externalOutput !== true && status === "ok" && statusLabel === "applied";
  return { toolName, ...(sanitized && !workspaceWritePathDenied && obj?.externalOutput !== true ? { target: sanitized } : {}), status, ...(marker ? { evidence: marker } : {}),
    ...(command && { terminal: observeTerminal(command, status, exit, obj, isJob ? target : undefined) }),
    ...(checkKey ? { checkKey } : {}), ...(executionBlocked ? { executionBlocked: true } : {}),
    ...(workspaceWritePathDenied ? { workspaceWritePathDenied: true } : {}),
    ...(fileIssue && { fileIssue }),
    ...(workspaceWriteApplied ? { workspaceWriteApplied: true } : {}) };
}

const NODE_ID = /^[A-Za-z0-9_\-]{1,60}$/u;
const RESERVED_ID = /^(?:r\d+_|planner$|summary$|orchestrator(?:-|$)|fix_|reverify|delivery_retry$|check_reverify$)/iu;
// The desktop also indexes these identifiers in a plain object when replaying a turn.
const reservedPlannerId = (id: string) => RESERVED_ID.test(id) || Object.hasOwn(Object.prototype, id);

/** Assign ordinary IDs to model steps named like internal repair or system nodes.
 * Keep duplicate IDs and dangling references invalid for the graph validator. */
export function normalizePlannerIds(plan: DagExecutionPlan): DagExecutionPlan {
  const used = new Set(plan.nodes.flatMap(node => [node.id, ...node.dependsOn]));
  const renamed = new Map<string, string>();
  let index = 1;
  for (const { id } of plan.nodes) {
    if (!NODE_ID.test(id) || !reservedPlannerId(id) || renamed.has(id)) continue;
    while (used.has("step_" + index)) index++;
    renamed.set(id, "step_" + index++);
  }
  if (!renamed.size) return plan;
  const resolve = (id: string) => renamed.get(id) ?? id;
  return { ...plan, nodes: plan.nodes.map(node => ({
    ...node, id: resolve(node.id), dependsOn: node.dependsOn.map(resolve)
  })) };
}

export function validateDagDependencies(plan: DagExecutionPlan): void {
  const graph = new Map<string, readonly string[]>();
  for (const node of plan.nodes) {
    if (!NODE_ID.test(node.id) || reservedPlannerId(node.id)) {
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
const OMISSION = "\n…已节选…\n";

/** Keep the main results table together with its citations. A shorter table
 * describing failed attempts may precede the actual results. */
export function excerptHandoff(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= OMISSION.length) return OMISSION.slice(0, Math.max(0, limit));
  let table = "";
  let start = 0;
  for (const match of text.matchAll(/^[ \t]*\|[^\n]*\n[ \t]*\|[ \t]*:?-[ \t:|-]*\r?(?:\n[ \t]*\|[^\n]*)+/gm)) {
    if (match[0].length > table.length) {
      table = match[0];
      start = match.index;
    }
  }
  const spare = limit - table.length - 2 * OMISSION.length;
  if (table && spare >= 0) {
    const end = start + table.length;
    const head = Math.min(start, Math.max(Math.floor(spare / 2), spare - (text.length - end)));
    const tail = Math.min(text.length - end, spare - head);
    return text.slice(0, head) + (head < start ? OMISSION : "") + table +
      (end + tail < text.length ? OMISSION : "") + text.slice(text.length - tail);
  }
  const available = limit - OMISSION.length;
  return text.slice(0, Math.floor(available / 2)) + OMISSION + text.slice(-Math.ceil(available / 2));
}

/** Deterministic, bounded, one entry per direct upstream. No extra model round. */
export function formatDependencyHandoffs(records: readonly DependencyHandoff[]): string {
  if (records.length === 0) return "";
  const unique = [...new Map(records.map((record) => [record.id, record])).values()].slice(0, 12);
  const budget = Math.min(2_250, Math.floor((MAX_DEPENDENCY_CONTEXT - 32) / unique.length));
  return unique.map((record) => {
    const title = `【前置节点 ${clean(record.id).slice(0, 64)}：${clean(record.title).slice(0, 96)}】`;
    const verification = record.verification === "command" ? "\n检查证据：已观察到验证命令成功退出。"
      : record.verification === "operation" ? "\n操作证据：已核对终端执行结果。此凭据不代表代码测试通过。"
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

export function extractVerificationMarker(result: string): "VERIFY_PASSED" | "VERIFY_FAILED" | undefined {
  let fenced = false;
  let found: "VERIFY_PASSED" | "VERIFY_FAILED" | undefined;
  for (const rawLine of result.replace(/\r\n?/gu, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (/^```/u.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !trimmed) continue;
    const match = STATUS_LINE.exec(trimmed);
    if (match) found = match[1] as "VERIFY_PASSED" | "VERIFY_FAILED";
  }
  return found;
}

/** Evidence gates command-based verification but never asserts the test suite is exhaustive. */
export function assessVerification(
  result: string,
  instruction: string,
  entries: readonly ToolLedgerEntry[],
  options?: { upstreamChecks?: readonly ToolLedgerEntry[]; kind?: "operation" | "code"; requestedCommand?: string }
): {
  passed: boolean; evidence?: "command" | "static" | "operation"; recoverableFailure?: boolean; reason?: string;
} {
  const marker = extractVerificationMarker(result);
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
  if (operationVerification(instruction, options?.kind)) {
    const reason = evaluateOperation(entries.slice(correctedWrite + 1), instruction, marker, options?.requestedCommand);
    if (reason) return { passed: false, reason, recoverableFailure: false };
    return { passed: true, evidence: "operation" };
  }
  const checksAfterCorrection = correctedWrite < 0 ? checks : entries.slice(correctedWrite + 1)
    .filter((entry) => entry.evidence === "validation-command");
  const checkedAfterCorrection = checksAfterCorrection.some((entry) => entry.status === "ok");
  if (correctedWrite >= 0 && checksAfterCorrection.length === 0) {
    return { passed: false, reason: "已改用工作区内路径写入验证文件，但未观察到写入后的验证命令", recoverableFailure: false };
  }
  const indexedChecks = checks.map((entry, idx) => ({ entry, idx }));
  const latestChecks = new Map(indexedChecks.map((item) => [item.entry.checkKey ?? item.entry.target, item]));
  const lastPassedIdx = indexedChecks.reduce((max, item) => (item.entry.status === "ok" ? Math.max(max, item.idx) : max), -1);
  const hadFailures = [...latestChecks.values()].some(({ entry }) => entry.status === "error" && !entry.executionBlocked);
  const outstanding = [...latestChecks.values()].some(({ entry, idx }) => {
    if (entry.status === "pending") return true;
    if (entry.status === "rejected" || entry.executionBlocked) {
      // An earlier exploratory/blocked command (e.g. exit 127 command not found) superseded by a later passing check does not poison verification.
      return lastPassedIdx < 0 || idx > lastPassedIdx;
    }
    return false;
  });
  if (marker === "VERIFY_FAILED") {
    const observed = latestTerminals(entries).reverse().find(entry => describeTerminalIssue(entry));
    return {
      passed: false, reason: observed?.terminal.issue ? describeTerminalIssue(observed) :
        hadFailures ? "验证命令失败" : observed ? describeTerminalIssue(observed) : operationProblems.failed,
      recoverableFailure: hadFailures && !outstanding && !observed?.terminal.issue &&
        checksAfterCorrection.some((entry) => entry.status === "error" && !entry.executionBlocked)
    };
  }
  if (marker !== "VERIFY_PASSED") return { passed: false, reason: "缺少独立的验证结果标记" };
  if (checkedAfterCorrection && !hadFailures && !outstanding) return { passed: true, evidence: "command" };
  // 本节点未改写文件且无失败工具时，若直接上游节点在最后一次写入之后已观察到全部通过的验证命令，
  // 且本节点完成了源码/差异核对并确认 [VERIFY_PASSED]，沿用真实已观测的命令证据。
  if (
    latestChecks.size === 0 &&
    !entries.some((entry) => entry.status !== "ok" || /^(?:fs[_.](?:editFile|writeFile))$/u.test(entry.toolName)) &&
    options?.upstreamChecks?.length
  ) {
    const upstreamLatest = new Map(
      options.upstreamChecks
        .filter((entry) => entry.evidence === "validation-command")
        .map((entry) => [entry.checkKey ?? entry.target, entry])
    );
    const upstreamPassed = upstreamLatest.size > 0 && [...upstreamLatest.values()].every((entry) => entry.status === "ok");
    if (upstreamPassed && entries.some((entry) => entry.evidence === "source-read")) {
      return { passed: true, evidence: "command" };
    }
  }
  if (latestChecks.size === 0 && STATIC_ONLY.test(instruction) && entries.some((entry) => entry.evidence === "source-read") &&
    !entries.some((entry) => entry.status !== "ok" || /^(?:fs[_.](?:editFile|writeFile)|pty[_.]execCommand)$/u.test(entry.toolName))) {
    return { passed: true, evidence: "static" };
  }
  return { passed: false, reason: "没有观察到通过的验证命令或符合要求的静态检查" };
}
