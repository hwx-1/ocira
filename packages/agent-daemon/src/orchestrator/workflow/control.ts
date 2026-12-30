import type { WorkflowControlParams, WorkflowControlState, WorkflowRetry, WorkflowSuggestionParams } from "@myagent/protocol-sdk";
import type { SuggestionSource } from "./suggestion.js";
import type { RuntimeDagNode } from "./contracts.js";
import { nodeFailure } from "../dag-failure.js";
import type { WorkflowEdits } from "./revisions.js";

export interface WorkflowControlHooks {
  /** The host owns the transaction that records the new state and any revised input. */
  record(state: WorkflowControlState, retry?: WorkflowRetry): void;
  /** Yield the task slot while all runners are idle or parked at model boundaries. */
  idle?(wait: () => Promise<void>): Promise<void>;
  mode: "project" | "manual" | "direct";
  suggest?: SuggestionSource;
}

/** Cooperative control for a single local execution. State changes are synchronous
 * compare-and-swap operations, never a second scheduler or a replay of RPC events. */
export class WorkflowControl {
  private current: WorkflowControlState = { version: 0, paused: false, retryable: [] };
  private readonly wakeups = new Set<() => void>();
  private readonly parked = new Set<string>();
  private delegated = 0;
  private admission?: Promise<void>;
  private advice?: AbortController;

  constructor(
    private readonly nodes: ReadonlyMap<string, RuntimeDagNode>,
    private readonly edits: WorkflowEdits,
    private readonly hooks: WorkflowControlHooks
  ) {
    if (hooks.mode === "project") this.current.scheduledSkips = [];
  }

  get state() { return this.current; }

  private notify() {
    for (const wake of this.wakeups) wake();
  }

  private commit(patch: Partial<WorkflowControlState>, retry?: WorkflowRetry) {
    const next = { ...this.current, ...patch, version: this.current.version + 1 };
    this.hooks.record(next, retry);
    this.current = next;
    this.advice?.abort();
    this.notify();
    return next;
  }

  private retryTarget(input: WorkflowSuggestionParams) {
    const node = this.nodes.get(input.nodeId);
    if (!node || this.current.closed || this.current.version !== input.expectedVersion ||
        !this.current.retryable.includes(input.nodeId) || node.status !== "failed" || node.skipped || node.recoveredBy ||
        (this.edits.current(node)?.revision ?? 0) !== input.expectedRevision) {
      throw new Error("当前步骤已变化，请核对后重试。");
    }
    return node;
  }

  async suggest(input: WorkflowSuggestionParams, taskSignal: AbortSignal) {
    const node = this.retryTarget(input);
    if (!this.hooks.suggest) throw new Error("本轮无法生成建议。");
    if (this.advice) throw new Error("正在生成步骤建议，请稍后再试。");
    const request = this.advice = new AbortController();
    const signal = AbortSignal.any([taskSignal, request.signal, AbortSignal.timeout(45_000)]);
    try {
      signal.throwIfAborted();
      const result = await this.hooks.suggest(node, signal);
      signal.throwIfAborted();
      this.retryTarget(input);
      return result;
    } catch {
      // The model may include provider or user data in its raw errors.
      throw new Error(request.signal.aborted || taskSignal.aborted
        ? "工作流已更新，本次建议已取消。" : "未能生成建议。可手动调整步骤，或稍后再试。");
    } finally {
      this.advice = undefined;
    }
  }

  dispatch(input: WorkflowControlParams) {
    const { paused, version, retryable, closed } = this.current;
    if (closed || version !== input.expectedVersion) throw new Error("工作流状态已变化，请查看最新进度。");
    if (input.action === "pause" && !paused) return this.commit({ paused: true });
    if (input.action === "resume" && paused) return this.commit({ paused: false });
    if (input.action === "finish" && retryable.length) {
      return this.commit({ paused: false, retryable: [], closed: true });
    }
    if (input.action === "skip" || input.action === "unskip") {
      const node = this.nodes.get(input.nodeId);
      const scheduled = this.current.scheduledSkips;
      if (!scheduled || !node || node.status !== "pending" || node.clarification || node.requestedUserInput ||
          (this.edits.current(node)?.revision ?? 0) !== input.expectedRevision ||
          scheduled.includes(input.nodeId) !== (input.action === "unskip")) {
        throw new Error("只能更改尚未开始的步骤，请查看最新进度。");
      }
      return this.commit({ scheduledSkips: input.action === "skip"
        ? [...scheduled, node.id] : scheduled.filter(id => id !== node.id) });
    }
    if (input.action !== "retry" || !retryable.includes(input.nodeId)) {
      throw new Error("当前状态不支持这个操作。");
    }
    const node = this.retryTarget(input);
    const change = input.instruction && input.instruction !== node.instruction.trim()
      ? { revision: input.expectedRevision + 1, instruction: input.instruction, state: "applied" as const }
      : undefined;
    const retry = { nodeId: node.id, attempt: (node.manualRetries ?? 0) + 2, change };
    const next = this.commit({ retryable: retryable.filter(id => id !== node.id) }, retry);
    this.edits.reopen(node, change);
    node.manualRetries = retry.attempt - 1;
    node.previousLedger = [...node.previousLedger ?? [], ...node.toolLedger ?? []];
    // Provider errors can contain credentials and arbitrary response bodies.
    // The next model invocation receives only the same summary as the user.
    node.previousError = nodeFailure(node).summary;
    // Keep the original contract, write scope and sticky side-effect information.
    // Old receipts cannot attest a new check. The audit trail still includes them.
    node.status = "pending";
    delete node.toolLedger;
    delete node.connectionError;
    delete node.error;
    delete node.output;
    delete node.deliverable;
    delete node.verification;
    delete node.toolEventsObservable;
    return next;
  }

  /** Only settled runners are eligible. A verifier under automatic repair is
   * represented by its fix and retest, never by a second concurrent retry. */
  settled(node: RuntimeDagNode) {
    if (this.hooks.mode !== "manual" || this.current.closed || node.status !== "failed" ||
        node.skipped || node.recoveredBy || node.requestedUserInput || this.current.retryable.includes(node.id)) return;
    this.commit({ retryable: [...this.current.retryable, node.id] });
  }

  close() {
    if (!this.current.closed) this.commit({ closed: true, paused: false, retryable: [] });
  }

  /** A single subscription per waiter. Unsubscribe on both job completion and
   * cancellation, even if the workflow never receives another user action. */
  async untilChanged(signal?: AbortSignal, jobs?: Iterable<Promise<string>>) {
    signal?.throwIfAborted();
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; });
    this.wakeups.add(wake);
    signal?.addEventListener("abort", wake, { once: true });
    try {
      const result = jobs ? await Promise.race([...jobs, changed]) : await changed;
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener("abort", wake);
      this.wakeups.delete(wake);
    }
  }

  /** Only an outer model boundary certifies that the whole runner is idle.
   * A tool gate may be one of several concurrent invocations in a single step. */
  async boundary(signal?: AbortSignal, runner?: string) {
    if (runner && this.current.paused) {
      this.parked.add(runner);
      this.notify();
    }
    try {
      while (this.current.paused || this.admission) {
        if (this.admission) await this.admission;
        else await this.untilChanged(signal);
      }
      signal?.throwIfAborted();
    } finally {
      if (runner) this.parked.delete(runner);
    }
  }

  async delegatedRun<T>(run: () => Promise<T>) {
    this.delegated++;
    try { return await run(); }
    finally { this.delegated--; this.notify(); }
  }

  canYield(active: Iterable<string>) {
    return !!this.hooks.idle && this.current.paused && !this.delegated &&
      [...active].every(id => this.parked.has(id));
  }

  async idle(signal?: AbortSignal) {
    const wait = async () => {
      do { await this.untilChanged(signal); } while (this.current.paused);
    };
    if (!this.hooks.idle) return wait();
    // Do not release paused runners until the shared FIFO grants a new slot.
    this.admission = this.hooks.idle(wait);
    try { await this.admission; }
    finally { this.admission = undefined; }
  }
}
