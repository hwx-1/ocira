import { createHash } from "node:crypto";
import type { DagExecutionPlan } from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool, WORKSPACE_WRITE_PATH_DENIED } from "../sandbox/workspace-write-path.js";
import { denialReason, type FileIssue } from "../delivery/decision.js";
import { describeTerminalIssue, evaluateOperation, latestTerminals, observeTerminal, operationProblems, requestedCommandSettled,
  type TerminalObservation } from "./operation-evidence.js";
import { operationVerification } from "../intent/terminal-request.js";

export interface BrowserBarrierReceipt {
  kind: "captcha" | "anti_bot" | "login";
  /** Public host only (never URL paths, query strings, or credentials). */
  host?: string;
}

export interface ToolLedgerEntry {
  toolName: string;
  /** Display-only target; never raw tool stdout. */
  target?: string;
  status: "ok" | "error" | "rejected" | "pending";
  /** Locally observed evidence, not a claim taken from assistant prose. */
  evidence?: "source-read" | "validation-command";
  terminal?: TerminalObservation;
  browserBarrier?: BrowserBarrierReceipt;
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
  executionStop?: { reason: string; detail?: string };
}

export interface DependencyHandoffOptions {
  maxTotalChars?: number;
  maxPerNodeChars?: number;
  waterFill?: boolean;
  /** Tool name exposed to the downstream node for lossless paged reading of truncated deliverables. */
  readToolName?: string;
}

export interface FormattedDependencyHandoffs {
  text: string;
  truncatedIds: string[];
  incompleteIds: string[];
}

const normalizeName = (name: string) => name.replaceAll("_", ".");
const ENV_ASSIGNMENT_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"$`\\]*"|[^\s"'`$;&|<>]+)\s+)+/u;
// Only discard a leading PATH setup, never the command's exit status or a trailing shell list.
const PATH_SETUP = /^(?:export[ \t]+)?PATH=("?)(?:\$HOME|\$NVM_DIR|~)?\/[\w./:+-]+:\$PATH\1[ \t]*(?:;|&&|\r?\n)[ \t]*/u;
const SAFE_CD_SEGMENT = /^cd\s+(?:--\s+)?(?:'[^'\r\n;&|<>`$]+'|"[^"\r\n;&|<>`$]+"|[^\s'"\r\n;&|<>`$]+)$/u;
const TRAILING_STDERR_REDIRECT = /(?:\s+(?:2>&1|1>&2))+$/u;
const PKG_MANAGER_FLAGS = "(?:--(?:filter(?:=|\\s+)\\S+|dir(?:=|\\s+)\\S+|prefix(?:=|\\s+)\\S+|cwd(?:=|\\s+)\\S+|workspace(?:=|\\s+)\\S+|silent|quiet|recursive)|-[CF](?:\\s+\\S+)?|-[wqr])";
const CHECK_RUNNER_BIN = "(?:tsc|vue-tsc|svelte-check|vitest|jest|eslint|biome|oxlint|mocha|ava|playwright|cypress|prettier|pytest|mypy|ruff|flake8|pylint|pyright|swiftlint)";
const NODE_TEST = String.raw`(?:node(?:\s+--import(?:=|\s+)tsx)?|tsx)\s+--test(?=\s|$)`;
const CHECK_COMMAND = new RegExp(
  [
    // npm / pnpm / yarn / bun scripts & exec
    `^(?:npm|pnpm|yarn|bun)(?:\\s+${PKG_MANAGER_FLAGS})*\\s+(?:run\\s+)?(?:(?:[\\w.-]+:)?(?:test|lint|typecheck|type-check|check|build|bundle|verify|smoke|format:check)(?=[:\\s]|$)|exec\\s+(?:${CHECK_RUNNER_BIN}\\b|${NODE_TEST}|astro\\s+check\\b)|dlx\\s+${CHECK_RUNNER_BIN}\\b|${CHECK_RUNNER_BIN}\\b)`,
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
  // A login shell and a literal PATH setup are common with version managers.
  // Only unwrap a single shell argument and a leading assignment. Keep the
  // status of the actual check, never accept a general shell sequence.
  const raw = command.trim();
  const login = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-(?:li?|il?)?c\s+(['"])([^'"\\`\r\n]+)\1$/u.exec(raw);
  const trimmed = (login?.[2] ?? raw).trim().replace(PATH_SETUP, "");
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
  const rawBarrier = (name === "browser.fetch" || name === "browser.search") && typeof obj?.accessBarrier === "string"
    ? obj.accessBarrier : undefined;
  const barrierKind = rawBarrier === "captcha" || rawBarrier === "anti_bot" || rawBarrier === "login"
    ? rawBarrier : undefined;
  const barrierHost = barrierKind && typeof obj?.barrierHost === "string"
    ? clean(obj.barrierHost).slice(0, 80) : undefined;
  const browserBarrier: BrowserBarrierReceipt | undefined = barrierKind
    ? { kind: barrierKind, ...(barrierHost ? { host: barrierHost } : {}) } : undefined;
  return { toolName, ...(sanitized && !workspaceWritePathDenied && obj?.externalOutput !== true ? { target: sanitized } : {}), status, ...(marker ? { evidence: marker } : {}),
    ...(command && { terminal: observeTerminal(command, status, exit, obj, isJob ? target : undefined) }),
    ...(browserBarrier ? { browserBarrier } : {}),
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
const DEFAULT_NODE_HANDOFF_CAP = 2_250;
const OMISSION = "\n…已节选…\n";
const STOP_REASON_LABELS: Record<string, string> = {
  "step-limit": "达到单节点工具步数上限",
  "blocked-tools": "工具调用连续受阻",
  "duplicate-loop": "检测到重复调用并提前收敛",
  "tool-select-churn": "工具切换空转并提前收敛",
  "stalled-no-action": "探索步数达上限并提前收敛"
};

function findMainMarkdownTable(text: string): { table: string; start: number; end: number } | undefined {
  let table = "";
  let start = 0;
  for (const match of text.matchAll(/^[ \t]*\|[^\n]*\n[ \t]*\|[ \t]*:?-[ \t:|-]*\r?(?:\n[ \t]*\|[^\n]*)+/gm)) {
    if (match[0].length > table.length) {
      table = match[0];
      start = match.index;
    }
  }
  return table ? { table, start, end: start + table.length } : undefined;
}

/** Keep the main results table together with its citations. A shorter table
 * describing failed attempts may precede the actual results. */
export function excerptHandoff(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= OMISSION.length) return OMISSION.slice(0, Math.max(0, limit));
  const found = findMainMarkdownTable(text);
  const spare = found ? limit - found.table.length - 2 * OMISSION.length : -1;
  if (found && spare >= 0) {
    const head = Math.min(found.start, Math.max(Math.floor(spare / 2), spare - (text.length - found.end)));
    const tail = Math.min(text.length - found.end, spare - head);
    return text.slice(0, head) + (head < found.start ? OMISSION : "") + found.table +
      (found.end + tail < text.length ? OMISSION : "") + text.slice(text.length - tail);
  }
  const available = limit - OMISSION.length;
  return text.slice(0, Math.floor(available / 2)) + OMISSION + text.slice(-Math.ceil(available / 2));
}

function takeHeadByChars(points: readonly string[], startPt: number, maxPt: number, charBudget: number): number {
  let pt = startPt;
  let chars = 0;
  while (pt < maxPt && chars + points[pt].length <= charBudget) {
    chars += points[pt].length;
    pt++;
  }
  return pt - startPt;
}

function takeTailByChars(points: readonly string[], minPt: number, endPt: number, charBudget: number): number {
  let count = 0;
  let chars = 0;
  while (endPt - 1 - count >= minPt && chars + points[endPt - 1 - count].length <= charBudget) {
    chars += points[endPt - 1 - count].length;
    count++;
  }
  return count;
}

function excerptWithPointer(text: string, limit: number, nodeId: string, readToolName?: string): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  if (!readToolName || limit < 160) return { text: excerptHandoff(text, limit), truncated: true };
  const points = Array.from(text);
  const totalPoints = points.length;
  const safeId = clean(nodeId).slice(0, 64);
  const estimateMarker = (offsetPts: number, omittedPts: number) =>
    `\n…已节选（共 ${totalPoints} 字符，省略 ${omittedPts} 字符；可用 ${readToolName}({ nodeId: "${safeId}", offset: ${offsetPts}, limit: ${Math.min(12_000, Math.max(200, omittedPts))} }) 读取省略区间）…\n`;
  const probeMarker = estimateMarker(totalPoints, totalPoints);

  // Preserve the largest Markdown evidence table inline when it fits, while still giving
  // an exact read-back pointer for any omitted surrounding context.
  const found = findMainMarkdownTable(text);
  if (found) {
    const tableStartPts = Array.from(text.slice(0, found.start)).length;
    const tablePts = Array.from(found.table).length;
    const tableEndPts = tableStartPts + tablePts;
    const maxMarkerBudget = probeMarker.length + OMISSION.length;
    const spare = limit - found.table.length - maxMarkerBudget;
    if (spare >= 0) {
      const beforeChars = found.start;
      const afterChars = text.length - found.end;
      const headBudget = Math.min(beforeChars, Math.max(Math.floor(spare / 2), spare - afterChars));
      const tailBudget = Math.min(afterChars, spare - headBudget);
      const headPts = takeHeadByChars(points, 0, tableStartPts, headBudget);
      const tailPts = takeTailByChars(points, tableEndPts, totalPoints, tailBudget);
      const beforeOmitted = Math.max(0, tableStartPts - headPts);
      const afterOmitted = Math.max(0, totalPoints - tableEndPts - tailPts);
      const beforeMarker = beforeOmitted > 0 ? estimateMarker(headPts, beforeOmitted) : "";
      const afterMarker = afterOmitted > 0
        ? (beforeOmitted === 0 ? estimateMarker(tableEndPts, afterOmitted) : OMISSION)
        : "";
      return {
        text: `${points.slice(0, headPts).join("")}${beforeMarker}${found.table}${afterMarker}${points.slice(totalPoints - tailPts).join("")}`,
        truncated: beforeOmitted > 0 || afterOmitted > 0
      };
    }
  }

  // Reserve room for the pointer marker, then balance head and tail by code points so offset aligns cleanly.
  const usable = limit - probeMarker.length;
  if (usable < 60) return { text: excerptHandoff(text, limit), truncated: true };
  const headCharBudget = Math.floor(usable / 2);
  const tailCharBudget = usable - headCharBudget;
  const headPts = takeHeadByChars(points, 0, totalPoints, headCharBudget);
  const tailPts = takeTailByChars(points, headPts, totalPoints, tailCharBudget);
  const omittedPts = Math.max(0, totalPoints - headPts - tailPts);
  if (omittedPts === 0) return { text, truncated: false };
  const marker = estimateMarker(headPts, omittedPts);
  return {
    text: `${points.slice(0, headPts).join("")}${marker}${points.slice(totalPoints - tailPts).join("")}`,
    truncated: true
  };
}

function formatReceiptLabel(entry: ToolLedgerEntry): string {
  if (entry.browserBarrier) {
    const scope = entry.browserBarrier.host ? `${entry.browserBarrier.host}:${entry.browserBarrier.kind}` : entry.browserBarrier.kind;
    return `${clean(entry.toolName).slice(0, 28)}(${scope})=${entry.status}`;
  }
  return `${clean(entry.toolName).slice(0, 28)}${entry.target ? `(${clean(entry.target).slice(0, 72)})` : ""}=${entry.status}`;
}

/** Deterministic, bounded, one entry per direct upstream. Supports water-filling and lossless read-back pointers. */
export function formatDependencyHandoffsDetailed(
  records: readonly DependencyHandoff[],
  options?: DependencyHandoffOptions
): FormattedDependencyHandoffs {
  if (records.length === 0) return { text: "", truncatedIds: [], incompleteIds: [] };
  const unique = [...new Map(records.map((record) => [record.id, record])).values()].slice(0, 12);
  const maxTotal = options?.maxTotalChars ?? MAX_DEPENDENCY_CONTEXT;
  const maxPerNode = options?.maxPerNodeChars ?? (options?.waterFill ? DEFAULT_NODE_HANDOFF_CAP : maxTotal);
  const equalBudget = Math.min(maxPerNode, Math.floor((maxTotal - 32) / unique.length));
  const items = unique.map((record) => {
    const title = `【前置节点 ${clean(record.id).slice(0, 64)}：${clean(record.title).slice(0, 96)}】`;
    const verification = record.verification === "command" ? "\n检查证据：已观察到验证命令成功退出。"
      : record.verification === "operation" ? "\n操作证据：已核对终端执行结果。此凭据不代表代码测试通过。"
      : record.verification === "static" ? "\n检查证据：已观察到源码读取，仅为静态核查。" : "";
    const stopNotice = record.executionStop
      ? `\n执行受限：${STOP_REASON_LABELS[record.executionStop.reason] ?? clean(record.executionStop.reason).slice(0, 40)}（结果可能不完整，请核查遗漏项）。`
      : "";
    const useful = (record.receipts ?? []).filter((r) =>
      r.evidence || r.browserBarrier || /^fs[_.](?:writeFile|editFile)$/u.test(r.toolName));
    const labels = [...new Set(useful.map(formatReceiptLabel))].slice(-9).join("、");
    const receipts = labels ? `\n实际工具回执：${excerptHandoff(labels, Math.max(40, Math.floor(equalBudget * .32)))}` : "";
    const header = `${title}${verification}${stopNotice}${receipts}\n节点结论（仅供参考）：\n`;
    const body = record.deliverable?.trim() || "无文本交接。";
    return { record, header, body };
  });

  let bodyBudgets: number[];
  if (options?.waterFill) {
    const separatorChars = (items.length - 1) * 2;
    const totalHeaderChars = items.reduce((sum, item) => sum + item.header.length, 0);
    const pool = Math.max(80 * items.length, maxTotal - 32 - separatorChars - totalHeaderChars);
    const needed = items.map((item) => Math.min(item.body.length, Math.max(80, maxPerNode - item.header.length)));
    bodyBudgets = new Array<number>(items.length).fill(0);
    let active = items.map((_, i) => i);
    let remainingPool = pool;
    while (active.length > 0) {
      const share = Math.max(80, Math.floor(remainingPool / active.length));
      const small = active.filter((i) => needed[i] <= share);
      if (small.length === 0) {
        for (const i of active) bodyBudgets[i] = Math.min(needed[i], share);
        break;
      }
      for (const i of small) {
        bodyBudgets[i] = needed[i];
        remainingPool = Math.max(0, remainingPool - needed[i]);
      }
      const smallSet = new Set(small);
      active = active.filter((i) => !smallSet.has(i));
    }
  } else {
    bodyBudgets = items.map((item) => Math.max(40, equalBudget - item.header.length));
  }

  const truncatedIds: string[] = [];
  const incompleteIds: string[] = [];
  const sections = items.map((item, idx) => {
    if (item.record.executionStop) incompleteIds.push(item.record.id);
    const { text: delivery, truncated } = excerptWithPointer(
      item.body,
      bodyBudgets[idx],
      item.record.id,
      options?.readToolName
    );
    if (truncated) truncatedIds.push(item.record.id);
    return `${item.header}${delivery}`;
  });
  return { text: sections.join("\n\n"), truncatedIds, incompleteIds };
}

/** Deterministic, bounded, one entry per direct upstream. No extra model round. */
export function formatDependencyHandoffs(
  records: readonly DependencyHandoff[],
  options?: DependencyHandoffOptions
): string {
  return formatDependencyHandoffsDetailed(records, options).text;
}

const STATUS_LINE = /^(?:\s*(?:\*\*)?)\[(VERIFY_PASSED|VERIFY_FAILED)\](?:\*\*)?(?:$|[\s:：])/u;
const STATIC_ONLY = /(?:仅|只做|只进行)(?:做|进行)?(?:静态|源码审查|代码审查)|(?:静态(?:核[查验]|审[核查计]|分析)|只读审查)(?:为主|即可|，不运行|，无需构建)|\bstatic[- ](?:only|review|analysis)\b|\bread[- ]only (?:audit|review)\b/iu;

export function staticVerificationOnly(instruction: string) {
  return STATIC_ONLY.test(instruction);
}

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
  options?: { upstreamChecks?: readonly ToolLedgerEntry[]; kind?: "operation" | "code"; requestedCommand?: string;
    nativeReady?: TerminalObservation }
): {
  passed: boolean; evidence?: "command" | "static" | "operation"; recoverableFailure?: boolean; reason?: string;
} {
  const marker = extractVerificationMarker(result);
  let lastDeniedWrite = -1;
  let correctedWrite = -1;
  let lastWrite = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.workspaceWriteApplied) lastWrite = index;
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
    const reason = evaluateOperation(entries.slice(correctedWrite + 1), instruction, marker, options?.requestedCommand, options?.nativeReady);
    if (reason) return { passed: false, reason, recoverableFailure: false };
    return { passed: true, evidence: "operation" };
  }
  const checks = entries.filter((entry) => entry.evidence === "validation-command");
  // Each background dispatch has its own identity. A second launch of the
  // same command cannot supply the missing exit status of the first.
  if (latestTerminals(checks).some(entry => entry.status === "pending")) {
    return { passed: false, reason: operationProblems.pending, recoverableFailure: false };
  }
  const checksAfterCorrection = lastWrite < 0 ? checks : entries.slice(lastWrite + 1)
    .filter((entry) => entry.evidence === "validation-command");
  const checkedAfterCorrection = checksAfterCorrection.some((entry) => entry.status === "ok");
  if (correctedWrite >= 0 && checksAfterCorrection.length === 0) {
    return { passed: false, reason: "已改用工作区内路径写入验证文件，但未观察到写入后的验证命令", recoverableFailure: false };
  }
  const indexedChecks = checks.map((entry, idx) => ({ entry, idx }));
  const latestChecks = new Map(indexedChecks.map((item) => [item.entry.checkKey ?? item.entry.target, item]));
  const lastPassedIdx = indexedChecks.reduce((max, item) => (item.entry.status === "ok" ? Math.max(max, item.idx) : max), -1);
  // A failed check must have the same meaning whether the model supplied the
  // right marker or not. Include a real pending/blocked reason before asking
  // for more evidence. Never rerun a check which may still be running.
  const unresolved = [...latestChecks.values()].filter(({ entry, idx }) =>
    entry.status === "pending" || entry.status === "error" && !entry.executionBlocked ||
    (entry.status === "rejected" || entry.executionBlocked) && idx > lastPassedIdx);
  if (unresolved.length) {
    const hadFailures = unresolved.some(({ entry }) => entry.status === "error" && !entry.executionBlocked);
    const outstanding = unresolved.some(({ entry }) => entry.status === "pending" || entry.status === "rejected" || entry.executionBlocked);
    const failure = unresolved.find(({ entry }) => entry.status === "pending")?.entry ??
      unresolved.find(({ entry }) => entry.terminal?.issue)?.entry ?? unresolved.at(-1)?.entry;
    return {
      passed: false,
      reason: failure?.terminal?.issue || failure?.status === "pending" ? describeTerminalIssue(failure)
        : hadFailures ? "验证命令失败" : operationProblems.rejected,
      recoverableFailure: marker === "VERIFY_FAILED" && hadFailures && !outstanding && !failure?.terminal?.issue &&
        checksAfterCorrection.some(entry => entry.status === "error" && !entry.executionBlocked)
    };
  }
  if (options?.requestedCommand && !requestedCommandSettled(checksAfterCorrection.filter(entry => entry.status === "ok"), options.requestedCommand)) {
    return { passed: false, reason: "尚无与目标匹配的检查命令回执", recoverableFailure: false };
  }
  if (marker === "VERIFY_FAILED") {
    const observed = latestTerminals(entries).reverse().find(entry => describeTerminalIssue(entry));
    return {
      passed: false, reason: observed ? describeTerminalIssue(observed) : operationProblems.failed,
      recoverableFailure: false
    };
  }
  if (marker !== "VERIFY_PASSED") return { passed: false, reason: "缺少独立的验证结果标记" };
  if (checkedAfterCorrection) return { passed: true, evidence: "command" };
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
    const upstreamPassed = upstreamLatest.size > 0 && [...upstreamLatest.values()].every((entry) => entry.status === "ok") &&
      !latestTerminals(options.upstreamChecks).some(entry => entry.status === "pending");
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
