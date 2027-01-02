import type { CoreMessage } from "ai";
import {
  classifyExternalToolFailure,
  resolveExecutionFallback,
  type FallbackCapabilities,
  type FallbackPlan
} from "../fallback-policy.js";

export interface ExecutionExpectation {
  /** True when the turn expects workspace file edits or new workspace files. */
  workspaceWrite?: boolean;
  /** True when the turn expects a downloadable artifact via create_document. */
  documentOutput?: boolean;
  /** True for dedicated verification nodes (shell checks are expected, writes are not). */
  verification?: boolean;
}

export interface FallbackRuntimeContext {
  userRequest?: string;
  capabilities(): FallbackCapabilities;
  promoteGroup?(group: "computer" | "edit" | "document"): string[];
}

export interface GovernorThresholds {
  /** Shell-only steps without any write/document before first convergence nudge. */
  shellNudgeAfter?: number;
  /** Unproductive / stalled non-mutating steps without any write/document before first convergence nudge. */
  exploreNudgeAfter?: number;
  /** Total non-mutating steps (including productive novel discovery) before first convergence nudge. */
  discoveryNudgeAfter?: number;
  /** Additional consecutive idle steps after the first nudge. */
  secondNudgeGap?: number;
  /** Additional consecutive idle steps after the second nudge before stopping. */
  stopAfterSecondNudge?: number;
  /** Consecutive steps where all tool calls failed/rejected/empty-search before targeted blocker nudge. */
  blockedNudgeAfter?: number;
  /** Repeated identical calls before duplicate-loop nudge. */
  duplicateCallThreshold?: number;
}

export type ExecutionStopReason =
  | "duplicate-loop"
  | "tool-select-churn"
  | "blocked-tools"
  | "stalled-no-action"
  | "step-limit";

export interface ExecutionTelemetry {
  nonMutatingSteps: number;
  productiveDiscoverySteps: number;
  stalledSteps: number;
  shellStepsWithoutAction: number;
  failedToolSteps: number;
  rejectedToolSteps: number;
  emptySearchSteps: number;
  successfulWrites: number;
  successfulDocuments: number;
}

export interface ExecutionStopSummary extends ExecutionTelemetry {
  reason: ExecutionStopReason;
  detail?: string;
}

export type GovernorDecision =
  | { action: "continue" }
  | { action: "fallback"; plan: FallbackPlan }
  | { action: "nudge"; reason: "duplicate-loop" | "tool-select-churn" | "blocked-tools" | "stalled-exploration" | "final-action-warning"; message: string }
  | { action: "stop"; reason: Exclude<ExecutionStopReason, "step-limit">; message: string };

interface ObservedCall {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

interface ObservedResult {
  toolCallId: string;
  toolName: string;
  result: unknown;
}

const POLLING_TOOLS = new Set(["job.status", "job.output", "agent.waitTasks", "worker.inbox", "worker.wait"]);
const WRITE_TOOLS = new Set(["fs.editFile", "fs.writeFile", "fs.writeAsset"]);
const DELEGATE_TOOLS = new Set(["agent.create", "agent.publishTask", "task.spawn", "group.publishTask", "group.createTask"]);
const DISCOVERY_TOOLS = new Set(["fs.readFile", "fs.readFiles", "fs.listDir", "fs.listRoots", "fs.searchCode", "git.status", "git.diff", "git.log", "git.show"]);
/** A new terminal result is useful even when a test found an error. Count
 * changing evidence, not command verbs. The keys live only in this loop. */
function terminalProgressKey(call: ObservedCall, result: unknown): string | undefined {
  const name = normalizeTool(call.toolName);
  if (name !== "pty.execCommand" && name !== "job.status" && name !== "job.output") return;
  const obj = asRecord(result);
  if (!obj || isRejectedToolResult(obj) || obj.isError || obj.error) return;
  const args = asRecord(call.args);
  const target = name === "pty.execCommand" ? args?.command : args?.jobId;
  const text = obj.output ?? obj.content ?? obj.logTail;
  if (obj.exitCode !== 0 && obj.status !== "running" && obj.status !== "completed" &&
      !(typeof obj.exitCode === "number" && obj.exitCode > 0 && typeof text === "string" && text.trim())) return;
  return fingerprint(name, { target, jobId: obj.jobId, exit: obj.exitCode, status: obj.status,
    offset: obj.nextOffset, tail: typeof text === "string" ? text.slice(-500) : undefined });
}

function normalizeTool(name: string): string {
  return name.replaceAll("_", ".");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function canonicalize(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== "object") {
    return typeof value === "string" ? value.trim().slice(0, 500) : value;
  }
  if (Array.isArray(value)) return value.slice(0, 16).map(item => canonicalize(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort().slice(0, 32)) {
    out[key] = canonicalize((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function fingerprint(toolName: string, args: unknown): string {
  try {
    return `${normalizeTool(toolName)}:${JSON.stringify(canonicalize(args))}`;
  } catch {
    return normalizeTool(toolName);
  }
}

function isSandboxDeniedResult(result: unknown): boolean {
  const obj = asRecord(result);
  return obj?.sandboxDenied === true;
}

function isRejectedToolResult(result: unknown): boolean {
  const obj = asRecord(result);
  if (!obj) return false;
  const status = typeof obj.status === "string" ? obj.status : "";
  if (status === "rejected" || status === "denied") return true;
  const code = typeof obj.code === "string" ? obj.code : "";
  return code === "POLICY_DENIED" || code === "WORKSPACE_READ_PATH_DENIED" || code === "PERMISSIONS_CHANGED";
}

function isFailedToolResult(result: unknown): boolean {
  const obj = asRecord(result);
  if (!obj) return false;
  if (isRejectedToolResult(obj) || isSandboxDeniedResult(obj) || obj.isError === true || typeof obj.error === "string") return true;
  const status = typeof obj.status === "string" ? obj.status : "";
  if (status === "failed" || status === "cancelled" || status === "conflict") return true;
  if (typeof obj.exitCode === "number" && obj.exitCode !== 0) return true;
  if (typeof obj.succeeded === "number" && typeof obj.failed === "number" && obj.succeeded === 0 && obj.failed > 0) return true;
  return false;
}

function isEmptySearchResult(toolName: string, result: unknown): boolean {
  if (normalizeTool(toolName) !== "fs.searchCode") return false;
  const obj = asRecord(result);
  if (!obj || typeof obj.error === "string") return false;
  const matches = typeof obj.matches === "string" ? obj.matches.trim() : "";
  return !matches || matches === "未找到匹配项";
}

function discoveryTargets(call: ObservedCall, result: unknown): string[] {
  const name = normalizeTool(call.toolName);
  if (!DISCOVERY_TOOLS.has(name) || isFailedToolResult(result) || isEmptySearchResult(call.toolName, result)) {
    return [];
  }
  const args = asRecord(call.args);
  if (name === "fs.readFile") {
    const file = typeof args?.filePath === "string" ? args.filePath : "";
    const range = `${args?.startLine ?? ""}:${args?.endLine ?? ""}`;
    return file ? [`read:${file}:${range}`] : [];
  }
  if (name === "fs.readFiles" && Array.isArray(args?.files)) {
    const keys: string[] = [];
    for (const raw of args.files) {
      const item = asRecord(raw);
      const file = typeof item?.filePath === "string" ? item.filePath : "";
      if (file) keys.push(`read:${file}:${item?.startLine ?? ""}:${item?.endLine ?? ""}`);
    }
    return keys;
  }
  if (name === "fs.listDir") {
    return [`list:${typeof args?.dirPath === "string" ? args.dirPath : "."}`];
  }
  if (name === "fs.searchCode") {
    const query = typeof args?.query === "string" ? args.query : "";
    const dir = typeof args?.dir === "string" ? args.dir : "";
    return query ? [`search:${dir}:${query}`] : [];
  }
  return [`inspect:${fingerprint(call.toolName, call.args)}`];
}

function isSuccessfulWriteResult(toolName: string, result: unknown): boolean {
  const name = normalizeTool(toolName);
  const obj = asRecord(result);
  if (!obj || obj.isError || typeof obj.error === "string") return false;
  if (name === "create.document") return obj?.ok === true;
  const status = typeof obj?.status === "string" ? obj.status : "";
  if (["rejected", "denied", "conflict", "cancelled", "failed"].includes(status)) return false;
  return status === "applied" || obj?.ok === true || obj?.written === true || !status;
}

function extractStepExchange(messages: readonly CoreMessage[]): { calls: ObservedCall[]; results: Map<string, ObservedResult> } {
  const calls: ObservedCall[] = [];
  const results = new Map<string, ObservedResult>();
  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && part.type === "tool-call" && "toolCallId" in part && "toolName" in part) {
          calls.push({
            toolCallId: String(part.toolCallId),
            toolName: String(part.toolName),
            args: "args" in part ? part.args : undefined
          });
        }
      }
    } else if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && part.type === "tool-result" && "toolCallId" in part && "toolName" in part) {
          results.set(String(part.toolCallId), {
            toolCallId: String(part.toolCallId),
            toolName: String(part.toolName),
            result: "result" in part ? part.result : undefined
          });
        }
      }
    }
  }
  return { calls, results };
}

/**
 * Progress-aware runtime governor for an agent node invocation.
 * Observes actual tool calls and receipts (never prose) to distinguish genuine
 * multi-file codebase discovery from duplicate loops, blocked-tool spinning,
 * tools_select churn, and stalled exploration on write/document tasks.
 */
export class AgentExecutionGovernor {
  private readonly shellNudgeAfter: number;
  private readonly exploreNudgeAfter: number;
  private readonly discoveryNudgeAfter: number;
  private readonly secondNudgeGap: number;
  private readonly stopAfterSecondNudge: number;
  private readonly blockedNudgeAfter: number;
  private readonly duplicateCallThreshold: number;

  private callCounts = new Map<string, number>();
  private seenDiscovery = new Set<string>();
  private seenTerminalResults = new Set<string>();
  private idleSteps = 0;
  private successfulWrites = 0;
  private successfulDocuments = 0;
  private shellStepsWithoutAction = 0;
  private nonMutatingSteps = 0;
  private productiveDiscoverySteps = 0;
  private stalledSteps = 0;
  private failedToolSteps = 0;
  private rejectedToolSteps = 0;
  private emptySearchSteps = 0;
  private consecutiveBlockedSteps = 0;
  private deniedShellSteps = 0;
  private sandboxDeniedSteps = 0;
  private browserBarrierSpinSteps = 0;
  private browserBarrierNudged = false;
  private stepsSinceLastNudge = 0;
  private consecutiveSelectOnlySteps = 0;
  private consecutiveDuplicateSteps = 0;
  private stallNudges = 0;
  private blockedNudged = false;
  private duplicateNudged = false;
  private selectNudged = false;
  private handledFallbacks = new Set<string>();

  constructor(
    private readonly expectation: ExecutionExpectation = {},
    thresholds: GovernorThresholds = {},
    private readonly fallback?: FallbackRuntimeContext
  ) {
    this.shellNudgeAfter = Math.max(2, thresholds.shellNudgeAfter ?? 16);
    this.exploreNudgeAfter = Math.max(3, thresholds.exploreNudgeAfter ?? 16);
    this.discoveryNudgeAfter = Math.max(
      this.exploreNudgeAfter,
      thresholds.discoveryNudgeAfter ?? Math.max(this.exploreNudgeAfter * 2, 40)
    );
    this.secondNudgeGap = Math.max(2, thresholds.secondNudgeGap ?? 12);
    this.stopAfterSecondNudge = Math.max(2, thresholds.stopAfterSecondNudge ?? 10);
    this.blockedNudgeAfter = Math.max(2, thresholds.blockedNudgeAfter ?? 4);
    this.duplicateCallThreshold = Math.max(2, thresholds.duplicateCallThreshold ?? 4);
  }

  reset() {
    this.callCounts.clear();
    this.seenDiscovery.clear();
    this.seenTerminalResults.clear();
    this.idleSteps = 0;
    this.successfulWrites = 0;
    this.successfulDocuments = 0;
    this.shellStepsWithoutAction = 0;
    this.nonMutatingSteps = 0;
    this.productiveDiscoverySteps = 0;
    this.stalledSteps = 0;
    this.failedToolSteps = 0;
    this.rejectedToolSteps = 0;
    this.emptySearchSteps = 0;
    this.consecutiveBlockedSteps = 0;
    this.deniedShellSteps = 0;
    this.sandboxDeniedSteps = 0;
    this.browserBarrierSpinSteps = 0;
    this.browserBarrierNudged = false;
    this.stepsSinceLastNudge = 0;
    this.consecutiveSelectOnlySteps = 0;
    this.consecutiveDuplicateSteps = 0;
    this.stallNudges = 0;
    this.blockedNudged = false;
    this.duplicateNudged = false;
    this.selectNudged = false;
    this.handledFallbacks.clear();
  }

  telemetry(): ExecutionTelemetry {
    return {
      nonMutatingSteps: this.nonMutatingSteps,
      productiveDiscoverySteps: this.productiveDiscoverySteps,
      stalledSteps: this.stalledSteps,
      shellStepsWithoutAction: this.shellStepsWithoutAction,
      failedToolSteps: this.failedToolSteps,
      rejectedToolSteps: this.rejectedToolSteps,
      emptySearchSteps: this.emptySearchSteps,
      successfulWrites: this.successfulWrites,
      successfulDocuments: this.successfulDocuments
    };
  }

  stopSummary(reason: ExecutionStopReason, detail?: string): ExecutionStopSummary {
    return { reason, ...this.telemetry(), ...(detail ? { detail } : {}) };
  }

  evaluate(stepMessages: readonly CoreMessage[], availableTools: readonly string[]): GovernorDecision {
    const { calls, results } = extractStepExchange(stepMessages);
    if (calls.length === 0) return { action: "continue" };

    // 0. Governed external-tool fallback (e.g. MCP quota exhausted -> authorized desktop app / local deliverable).
    if (this.fallback) {
      for (const call of calls) {
        const receipt = results.get(call.toolCallId);
        const failure = classifyExternalToolFailure(call.toolName, receipt?.result, this.fallback.userRequest);
        if (!failure) continue;
        const key = `${failure.toolName}:${failure.kind}`;
        if (this.handledFallbacks.has(key)) continue;
        const plan = resolveExecutionFallback(failure, this.fallback.capabilities());
        if (!plan) continue;
        this.handledFallbacks.add(key);
        if ("promoteGroup" in plan && plan.promoteGroup) {
          this.fallback.promoteGroup?.(plan.promoteGroup);
        }
        return { action: "fallback", plan };
      }
    }

    let sawWrite = false;
    let sawDocument = false;
    let sawDelegation = false;
    let sawAsk = false;
    let sawShell = false;
    let sawTerminalProgress = false;
    let waitingForJob = false;
    let deniedShell = false;
    let sandboxDeniedShell = false;
    let sawBrowserBarrier = false;
    let sawShortCircuitedBarrier = false;
    let barrierHostLabel = "";
    let sawNovelDiscovery = false;
    let sawRejected = false;
    let sawFailed = false;
    let sawEmptySearch = false;
    let allUnproductive = true;
    let allSelect = true;
    let allRepeated = true;
    let repeatedToolLabel = "";

    for (const call of calls) {
      const normalized = normalizeTool(call.toolName);
      const receipt = results.get(call.toolCallId);
      const rawResult = receipt?.result;
      if (normalized !== "tools.select") allSelect = false;
      if (normalized === "pty.execCommand") sawShell = true;
      if (normalized === "user.ask") sawAsk = true;
      if (DELEGATE_TOOLS.has(normalized)) sawDelegation = true;
      if (WRITE_TOOLS.has(normalized) && isSuccessfulWriteResult(call.toolName, rawResult)) {
        sawWrite = true;
        this.successfulWrites++;
      }
      if (normalized === "create.document" && isSuccessfulWriteResult(call.toolName, rawResult)) {
        sawDocument = true;
        this.successfulDocuments++;
      }
      const rejected = isRejectedToolResult(rawResult);
      const sandboxDenied = isSandboxDeniedResult(rawResult);
      if (rejected && normalized === "pty.execCommand") deniedShell = true;
      if (sandboxDenied && (normalized === "pty.execCommand" || normalized === "job.status" || normalized === "job.output")) {
        sandboxDeniedShell = true;
      }
      const rawObj = asRecord(rawResult);
      if ((normalized === "browser.fetch" || normalized === "browser.search") && typeof rawObj?.accessBarrier === "string") {
        sawBrowserBarrier = true;
        if (rawObj.shortCircuited === true) sawShortCircuitedBarrier = true;
        if (!barrierHostLabel && typeof rawObj.barrierHost === "string") barrierHostLabel = rawObj.barrierHost;
      }
      const failed = isFailedToolResult(rawResult);
      const emptySearch = isEmptySearchResult(call.toolName, rawResult);
      if (rejected) sawRejected = true;
      if (failed) sawFailed = true;
      if (emptySearch) sawEmptySearch = true;
      if (!failed && !emptySearch) {
        allUnproductive = false;
      }
      for (const target of discoveryTargets(call, rawResult)) {
        if (!this.seenDiscovery.has(target)) {
          this.seenDiscovery.add(target);
          sawNovelDiscovery = true;
        }
      }
      const progress = terminalProgressKey(call, rawResult);
      if (progress && !this.seenTerminalResults.has(progress)) {
        this.seenTerminalResults.add(progress);
        sawTerminalProgress = true;
      }
      if (POLLING_TOOLS.has(normalized) && !failed && (rawObj?.status === "running" ||
          Array.isArray(rawObj?.jobs) && rawObj.jobs.some(job => job?.status === "running"))) waitingForJob = true;
      if (POLLING_TOOLS.has(normalized)) {
        allRepeated = false;
      } else {
        const key = progress ?? fingerprint(call.toolName, call.args);
        const count = (this.callCounts.get(key) ?? 0) + 1;
        this.callCounts.set(key, count);
        if (count < 2) {
          allRepeated = false;
        } else if (count >= this.duplicateCallThreshold && !repeatedToolLabel) {
          repeatedToolLabel = call.toolName;
        }
      }
    }

    if (sawRejected) this.rejectedToolSteps++;
    if (sawFailed) this.failedToolSteps++;
    if (sawEmptySearch) this.emptySearchSteps++;

    // Changing argv cannot resolve a denied authorization. Apply this limit to
    // verification and read-only tasks as well, independently of write progress.
    if (!allUnproductive && !allSelect) {
      this.deniedShellSteps = 0;
      this.sandboxDeniedSteps = 0;
      this.browserBarrierSpinSteps = 0;
      this.browserBarrierNudged = false;
    }
    if (deniedShell && allUnproductive) {
      this.deniedShellSteps++;
      if (this.deniedShellSteps >= 4) return {
        action: "stop", reason: "blocked-tools",
        message: "终端操作已连续多次被拒绝。停止调用工具，说明权限阻塞、已核实结果和未完成的步骤，不得声称验证已通过。"
      };
      if (this.deniedShellSteps === 2) return {
        action: "nudge", reason: "blocked-tools",
        message: "终端执行连续被拒绝，请勿更换命令写法重复尝试。仅在已有权限内核对其他证据，无法继续时请明确汇报阻塞原因。"
      };
    }
    if (sandboxDeniedShell && allUnproductive) {
      this.sandboxDeniedSteps++;
      if (this.sandboxDeniedSteps >= 4) return {
        action: "stop", reason: "blocked-tools",
        message: "终端操作已连续多次被系统沙箱拦截。请停止调用工具，说明沙箱拦截原因、已核实结果和未完成的步骤，不得声称验证已通过。"
      };
      if (this.sandboxDeniedSteps === 2) return {
        action: "nudge", reason: "blocked-tools",
        message: "【执行纠偏】终端命令连续被系统沙箱拦截。请勿在沙箱内重复执行同类受限命令：能在工作区内完成的请调整路径；若确需真机验证、模拟器、原生桌面启动或宿主工具链（Xcode DerivedData / adb / CoreDevice / WindowServer），请改用 pty_execCommand 并传 escalated=true 与具体 justification 申请单次本机人工审批；若策略不允许提权，请立即停止并如实汇报阻塞。"
      };
    }

    // Per-host CAPTCHA/login/anti-bot barriers cannot be passed by retrying paths on the
    // same host with stateless browser_fetch. Nudge read-only research nodes to pivot early.
    if (sawBrowserBarrier && allUnproductive) {
      this.browserBarrierSpinSteps++;
      if (this.browserBarrierSpinSteps >= 4) {
        return {
          action: "stop",
          reason: "blocked-tools",
          message: `网页读取持续在受限站点${barrierHostLabel ? `（${barrierHostLabel}）` : ""}触发人机验证或访问拦截。请停止继续请求该受限域名，基于已有证据汇总当前结果并明确说明受限条目与原因。`
        };
      }
      if ((sawShortCircuitedBarrier || this.browserBarrierSpinSteps >= 2) && !this.browserBarrierNudged) {
        this.browserBarrierNudged = true;
        const canSearch = availableTools.includes("browser_search");
        const canOpen = availableTools.includes("browser_open");
        const canAsk = availableTools.includes("user_ask");
        const pivot = [
          canSearch ? "立即改用 browser_search 检索公开期刊官网、镜像、出版社或学术索引页逐条查证" : "",
          canOpen && canAsk ? "若任务严格要求核验该主站交互页面，用 browser_open 打开并调用 user_ask 请用户协助" : ""
        ].filter(Boolean).join("；");
        return {
          action: "nudge",
          reason: "blocked-tools",
          message: `【执行纠偏】站点${barrierHostLabel ? ` ${barrierHostLabel}` : ""} 触发人机验证/访问拦截，无状态 browser_fetch 无法通过，请立即停止尝试该域名的其他入口。${pivot || "请改用其他公开来源或如实汇报受限项"}。`
        };
      }
    }

    // 1. tools_select churn: selecting tools repeatedly without invoking any working tool.
    if (allSelect) {
      this.consecutiveSelectOnlySteps++;
      if (this.consecutiveSelectOnlySteps >= 4) {
        return {
          action: "stop",
          reason: "tool-select-churn",
          message: "检测到连续多次仅切换工具而未执行实质操作。请停止调用工具，直接基于已有信息总结当前进展或说明阻塞原因。"
        };
      }
      if (this.consecutiveSelectOnlySteps >= 2 && !this.selectNudged) {
        this.selectNudged = true;
        const usable = availableTools.filter(name => name !== "tools_select").join("、");
        return {
          action: "nudge",
          reason: "tool-select-churn",
          message: `【执行纠偏】你已连续 ${this.consecutiveSelectOnlySteps} 步只调用 tools_select，未执行实际工具。当前已加载的工具：${usable || "无"}。请立即直接调用所需工具完成修改或文件生成，不要继续重复切换工具。`
        };
      }
    } else {
      this.consecutiveSelectOnlySteps = 0;
      this.selectNudged = false;
    }

    // Evaluate a whole parallel step before considering duplicates. A write
    // may share a batch with the very status check that it makes useful again.
    if (sawWrite || sawDocument || sawDelegation || sawAsk) {
      this.callCounts.clear();
      this.seenTerminalResults.clear();
      this.seenDiscovery.clear();
      this.nonMutatingSteps = 0;
      this.resetStall();
      return { action: "continue" };
    }

    const productive = sawNovelDiscovery || sawTerminalProgress || waitingForJob;
    if (productive || !allRepeated) {
      this.consecutiveDuplicateSteps = 0;
      this.duplicateNudged = false;
    } else {
      this.consecutiveDuplicateSteps++;
      if (this.consecutiveDuplicateSteps >= Math.max(1, this.duplicateCallThreshold - 2)) {
        const label = repeatedToolLabel ? "（" + repeatedToolLabel + "）" : "";
        if (this.duplicateNudged) return {
          action: "stop", reason: "duplicate-loop",
          message: "相同的工具调用" + label + "持续返回相同结果。请停止重复调用，汇总已确认的进展和剩余阻塞。"
        };
        this.duplicateNudged = true;
        return {
          action: "nudge", reason: "duplicate-loop",
          message: "工具调用" + label + "重复且没有新结果。请依据现有证据调整方法，必要时说明阻塞或调用 user_ask。"
        };
      }
    }

    if (this.expectation.verification) return { action: "continue" };

    const needsWrite = Boolean(this.expectation.workspaceWrite) && this.successfulWrites === 0;
    const needsDocument = Boolean(this.expectation.documentOutput) && this.successfulDocuments === 0;
    if (!needsWrite && !needsDocument) return { action: "continue" };

    this.nonMutatingSteps++;
    if (productive) {
      this.productiveDiscoverySteps++;
      this.resetStall();
      // Discovery milestones are advisory. They never arm the idle breaker.
      if (!waitingForJob && this.nonMutatingSteps % this.discoveryNudgeAfter === 0) {
        return { action: "nudge", reason: "stalled-exploration",
          message: "请简述已核实的进展和下一步，按任务需要继续探索、实施或验证。避免重复执行已经完成的操作。" };
      }
      return { action: "continue" };
    }
    if (sawShell) this.shellStepsWithoutAction++;
    this.stalledSteps++;
    this.idleSteps++;
    this.consecutiveBlockedSteps = allUnproductive ? this.consecutiveBlockedSteps + 1 : 0;
    if (this.stallNudges > 0) this.stepsSinceLastNudge++;

    const actionTools = this.describeActionTools(availableTools, needsWrite, needsDocument);
    const missingLabel = [
      needsWrite ? "代码修改/写入项目文件" : "",
      needsDocument ? "调用 create_document 生成交付文档" : ""
    ].filter(Boolean).join("与");

    // 3a. Targeted early diagnostic nudge when consecutive steps hit tool denials, failures, or zero-hit searches.
    if (this.stallNudges === 0 && !this.blockedNudged && this.consecutiveBlockedSteps >= this.blockedNudgeAfter) {
      this.blockedNudged = true;
      const symptoms = [
        this.rejectedToolSteps > 0 ? `策略/权限拒绝 ${this.rejectedToolSteps} 次` : "",
        this.emptySearchSteps > 0 ? `空命中检索 ${this.emptySearchSteps} 次` : "",
        this.failedToolSteps > 0 ? `工具调用失败 ${this.failedToolSteps} 次` : ""
      ].filter(Boolean).join("、");
      return {
        action: "nudge",
        reason: "blocked-tools",
        message:
          `【执行纠偏】你已连续 ${this.consecutiveBlockedSteps} 步工具调用无有效产出（${symptoms || "未获得有效结果"}）。` +
          `请不要继续用同类失败调用空转：改用 fs_listDir / fs_readFile 直接定位目标文件，或立即落实${missingLabel}（${actionTools}）；若确有权限或环境阻塞，请停止调用工具并明确汇报阻塞点。`
      };
    }

    // Only consecutive idle work advances the stop window.
    const shouldFirstNudge =
      this.shellStepsWithoutAction >= this.shellNudgeAfter ||
      this.idleSteps >= this.exploreNudgeAfter;

    if (this.stallNudges === 0 && shouldFirstNudge) {
      this.stallNudges = 1;
      this.stepsSinceLastNudge = 0;
      return {
        action: "nudge",
        reason: "stalled-exploration",
        message:
          `【执行收敛提醒】你已执行 ${this.nonMutatingSteps} 步只读/终端探索（有效读取 ${this.productiveDiscoverySteps} 步，非推进/终端 ${this.stalledSteps} 步），尚未完成${missingLabel}。` +
          `请停止继续探索，立即使用可用工具落地执行（${actionTools}）；若核实后确实无需修改或遇到明确阻塞，请立即停止调用工具并给出具体证据或调用 user_ask。`
      };
    }

    if (this.stallNudges === 1 && this.stepsSinceLastNudge >= this.secondNudgeGap) {
      this.stallNudges = 2;
      this.stepsSinceLastNudge = 0;
      return {
        action: "nudge",
        reason: "final-action-warning",
        message:
          `【最后收敛提醒】仍未观察到${missingLabel}。接下来请直接调用写入/文档工具（${actionTools}），禁止继续执行重复探索命令；若无法继续，请直接汇报阻塞原因并结束本轮。`
      };
    }

    if (this.stallNudges >= 2 && this.stepsSinceLastNudge >= this.stopAfterSecondNudge) {
      return {
        action: "stop",
        reason: "stalled-no-action",
        message:
          `本轮已探索 ${this.nonMutatingSteps} 步（有效读取 ${this.productiveDiscoverySteps} 步，非推进/终端 ${this.stalledSteps} 步）且在两次提醒后仍未完成${missingLabel}。请停止调用工具，立即如实总结已核实的事实、尚未完成的原因及具体阻塞点（不得声称已完成修改或生成文件）。`
      };
    }

    return { action: "continue" };
  }

  private resetStall() {
    this.idleSteps = 0;
    this.duplicateNudged = false;
    this.consecutiveDuplicateSteps = 0;
    this.shellStepsWithoutAction = 0;
    this.consecutiveBlockedSteps = 0;
    this.stepsSinceLastNudge = 0;
    this.stallNudges = 0;
    this.blockedNudged = false;
  }

  private describeActionTools(availableTools: readonly string[], needsWrite: boolean, needsDocument: boolean): string {
    const hints: string[] = [];
    if (needsWrite) {
      const writers = availableTools.filter(name => ["fs_editFile", "fs_writeFile", "fs_writeAsset"].includes(name));
      if (writers.length > 0) hints.push(`写文件工具：${writers.join("、")}`);
      else if (availableTools.includes("tools_select")) hints.push('可先调用 tools_select({ profile: "edit" }) 加载 fs_editFile/fs_writeFile');
    }
    if (needsDocument) {
      if (availableTools.includes("create_document")) hints.push("文档工具：create_document");
      else if (availableTools.includes("tools_select")) hints.push('可先调用 tools_select({ profile: "document" }) 加载 create_document');
    }
    return hints.join("；") || "请检查当前授权工具";
  }
}
