import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

export interface SandboxLimits {
  total: number;
  perTask: number;
}

export function sandboxLimits(execution: { maxNodesPerTask: number; maxConcurrentTasks: number }): SandboxLimits {
  const perTask = execution.maxNodesPerTask;
  // The tools are mostly I/O bound. Do not multiply two large user limits
  // into hundreds of open shells, proxy servers and sets of file handles.
  const total = Math.min(16, Math.max(8, os.availableParallelism()), execution.maxConcurrentTasks * perTask);
  return { total, perTask: Math.min(total, perTask) };
}

export interface SandboxInvocation {
  taskId: string;
  toolCallId: string;
  name: string;
  access: "read" | "write";
  /** Canonical file or directory names. Undefined covers all host paths. */
  paths?: readonly string[];
  signal?: AbortSignal;
  /** Called after a suspended approval regains an execution slot. */
  stillCurrent?: () => boolean;
}

export type SandboxInstance = Readonly<Pick<SandboxInvocation, "taskId" | "toolCallId" | "name" | "access"> & {
  id: string;
  signal?: AbortSignal;
}>;

interface InvocationScope {
  instance: SandboxInstance;
  stillCurrent?: () => boolean;
  suspend: <T>(approval: Promise<T>) => Promise<T>;
}

const scope = new AsyncLocalStorage<InvocationScope>();
export const currentSandboxInstance = () => scope.getStore()?.instance;

/** Only an approval that actually waits may yield the execution slot.
 * The original task signal remains the identity used for authorization. */
export function waitForSandboxApproval<T>(taskId: string, approval: Promise<T>): Promise<T> {
  const context = scope.getStore();
  return context?.instance.taskId === taskId ? context.suspend(approval) : approval;
}

export function sandboxResourcesCurrent(taskId: string) {
  const context = scope.getStore();
  return !context || (context.instance.taskId === taskId && context.stillCurrent?.() !== false);
}

export function sandboxSignal(taskId: string, taskSignal?: AbortSignal) {
  const instance = currentSandboxInstance();
  return instance?.taskId === taskId && instance.signal ? instance.signal : taskSignal;
}

export class SandboxQueueFull extends Error {
  constructor() { super("沙箱等待队列已满，本次工具未启动"); }
}

interface Reservation {
  instance: SandboxInstance;
  paths?: string[];
  grant?: () => void;
}

function key(file: string): string {
  const absolute = path.resolve(file).split(path.sep).join("/").normalize("NFC").toUpperCase().toLowerCase();
  return absolute.endsWith("/") ? absolute : absolute + "/";
}

function conflicts(a: Reservation, b: Reservation) {
  if (a.instance.access === "read" && b.instance.access === "read") return false;
  if (!a.paths || !b.paths) return true;
  const other = b.paths;
  return a.paths.some(x => other.some(y => x.startsWith(y) || y.startsWith(x)));
}

/** A pool of execution slots, never reused shell state. Each admission has
 * a new identity and the caller's original async authorization context. */
export class SandboxInstancePool {
  private readonly active = new Set<Reservation>();
  // Stable insertion order survives an approval pause and re-admission.
  private readonly pending = new Set<Reservation>();
  private limits: SandboxLimits;
  private peak = 0;

  constructor(limits: SandboxLimits) {
    this.limits = this.check(limits);
  }

  private check(limits: SandboxLimits) {
    for (const value of [limits.total, limits.perTask]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error("无效的沙箱并发限制");
    }
    return { ...limits };
  }

  configure(limits: SandboxLimits) {
    if (limits.total === this.limits.total && limits.perTask === this.limits.perTask) return;
    this.limits = this.check(limits);
    this.dispatch();
  }

  snapshot() {
    let waiting = 0;
    for (const entry of this.pending) if (entry.grant) waiting++;
    const approving = this.pending.size - this.active.size - waiting;
    return { ...this.limits, active: this.active.size, waiting, approving, peak: this.peak };
  }

  private acquire(reservation: Reservation) {
    const { signal } = reservation.instance;
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        reservation.grant = undefined;
        this.pending.delete(reservation);
        reject(signal!.reason);
        this.dispatch();
      };
      reservation.grant = () => {
        reservation.grant = undefined;
        signal?.removeEventListener("abort", abort);
        this.active.add(reservation);
        resolve();
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.dispatch();
    });
  }

  private async suspend<T>(entry: Reservation, approval: Promise<T>): Promise<T> {
    if (!this.active.delete(entry)) throw new Error("沙箱实例不在运行状态");
    this.dispatch();
    const decision = await approval;
    // The approval manager resolves a cancelled decision as a denial. Return
    // that receipt without reacquiring or waiting behind a running process.
    if (!entry.instance.signal?.aborted) {
      await this.acquire(entry);
      entry.instance.signal?.throwIfAborted();
    }
    return decision;
  }

  private dispatch() {
    if (this.pending.size === this.active.size || this.active.size >= this.limits.total) return;
    const counts = new Map<string, number>();
    for (const { instance: { taskId } } of this.active) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    // Paused approvals hold no global resource. Preserve dependencies inside
    // their own task, without making other conversations queue behind a person.
    while (this.active.size < this.limits.total && this.pending.size > this.active.size) {
      const earlier: Reservation[] = [];
      const paused: Reservation[] = [];
      let choice: Reservation | undefined;
      let best = this.limits.perTask;
      for (const request of this.pending) {
        if (this.active.has(request)) continue;
        const { taskId } = request.instance;
        if (!request.grant || paused.some(entry => entry.instance.taskId === taskId && conflicts(entry, request))) {
          paused.push(request);
          continue;
        }
        const count = counts.get(taskId) ?? 0;
        if (count < best && !earlier.some(entry => conflicts(entry, request)) &&
            ![...this.active].some(entry => conflicts(entry, request))) {
          choice = request;
          best = count;
          if (!count) break;
        }
        earlier.push(request);
      }
      if (!choice?.grant) return;
      counts.set(choice.instance.taskId, best + 1);
      choice.grant();
      this.peak = Math.max(this.peak, this.active.size);
    }
  }

  async run<T>(request: SandboxInvocation, execute: (instance: SandboxInstance) => Promise<T>): Promise<T> {
    const { taskId, toolCallId, name, access, signal } = request;
    signal?.throwIfAborted();
    const instance = Object.freeze({ taskId, toolCallId, name, access, signal, id: randomUUID() });
    const reservation = { instance, paths: request.paths?.length ? request.paths.map(key) : undefined };
    // Resume on the submitter's Promise continuation, not inside grant().
    // The latter runs in the context of whichever task released a slot.
    if (this.pending.size - this.active.size >= 256) throw new SandboxQueueFull();
    this.pending.add(reservation);
    try {
      await this.acquire(reservation);
      signal?.throwIfAborted();
      return await scope.run({
        instance, stillCurrent: request.stillCurrent, suspend: approval => this.suspend(reservation, approval)
      }, execute, instance);
    } finally {
      this.pending.delete(reservation);
      this.active.delete(reservation);
      this.dispatch();
    }
  }
}
