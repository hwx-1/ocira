import { createHash } from "node:crypto";
import type { TaskCheckReceipt } from "@myagent/protocol-sdk";
import { classifyToolReceipt, isValidationCommand } from "./dependency-handoff.js";
import { snapshotWorkspace } from "./workspace-evidence.js";

/** One ledger per execution. Only real tool calls can add entries. An older job cannot replace a newer run. */
export class WorkspaceChecks {
  private latest = new Map<string, TaskCheckReceipt>();
  private jobs = new Map<string, TaskCheckReceipt>();

  constructor(private roots: string[], private signal?: AbortSignal) {}

  get size() { return this.latest.size; }

  async observe<T>(name: string, args: Record<string, unknown>, execute: () => Promise<T>): Promise<T> {
    const command = name === "pty.execCommand" && typeof args?.command === "string" ? args.command.trim() : undefined;
    let entry = (name === "job.status" || name === "job.output") && typeof args?.jobId === "string"
      ? this.jobs.get(args.jobId) : undefined;
    if (command && isValidationCommand(command)) {
      const key = createHash("sha256").update(command).digest("hex");
      entry = { key, runner: command.split(/\s+/u)[0].slice(0, 80), status: "pending" };
      this.latest.set(key, entry);
      const baseline = await snapshotWorkspace(this.roots, this.signal);
      if (baseline.ok) entry.digest = baseline.digest;
      this.signal?.throwIfAborted();
    }
    if (!entry) return execute();
    try {
      const result = await execute();
      const obj = result && typeof result === "object" ? result as Record<string, unknown> : {};
      const receipt = classifyToolReceipt(name, command, obj);
      if (typeof obj.exitCode === "number" && Number.isInteger(obj.exitCode)) entry.exitCode = obj.exitCode;
      if (command && receipt.status === "pending" && typeof obj.jobId === "string") {
        entry.jobId = obj.jobId;
        this.jobs.set(obj.jobId, entry);
      }
      entry.status = receipt.status === "pending" ? "pending" :
        receipt.status === "rejected" || receipt.executionBlocked || entry.exitCode === undefined ? "blocked" :
        receipt.status === "ok" && entry.exitCode === 0 ? "passed" : "failed";
      if (entry.jobId && entry.status !== "pending") this.jobs.delete(entry.jobId);
      return result;
    } catch (err) {
      entry.status = "blocked";
      throw err;
    }
  }

  async verify(): Promise<TaskCheckReceipt[]> {
    if (!this.size) return [];
    const current = await snapshotWorkspace(this.roots, this.signal);
    return [...this.latest.values()].map(entry => {
      if (entry.status !== "passed") return { ...entry };
      if (!current.ok || !entry.digest) return { ...entry, status: "blocked" };
      return { ...entry, status: current.digest === entry.digest ? "passed" : "stale" };
    });
  }
}
