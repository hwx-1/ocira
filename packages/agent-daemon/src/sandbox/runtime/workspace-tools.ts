import { isDeepStrictEqual } from "node:util";
import type { CoreTool } from "ai";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { taskSandbox } from "../../context/task-sandbox.js";
import { isSafeReadOnlyCommand } from "../command-policy.js";
import { engineSettings } from "../../system/settings.js";
import { resolveBatchTargets, resolveSafePathInRoots, type WorkspaceRoots } from "../fs-safe.js";
import { sameTerminalProfile } from "../terminal-isolation.js";
import { isWorkspaceWriteTool } from "../workspace-write-path.js";
import { sameDirectory, tryCaptureDirectory } from "./directory.js";
import { SandboxInstancePool, SandboxQueueFull, sandboxLimits } from "./instance-pool.js";
import { independentTool } from "./tool-batch.js";

const reads = new Set([
  "fs.readFile", "fs.readFiles", "fs.listDir", "fs.listRoots", "fs.searchCode", "git.diff", "git.status"
]);

interface ToolOwner {
  taskId: string;
  roots: WorkspaceRoots;
  signal?: AbortSignal;
  round?: AbortSignal;
  current: () => boolean;
}

function hasToolHooks(settings: EngineSettings) {
  return settings.hooks.enabled && settings.hooks.events.some(rule =>
    rule.event === "pre-tool" || rule.event === "post-tool");
}

function canRead(name: string, args: unknown, settings: EngineSettings) {
  if (hasToolHooks(settings)) return false;
  if (reads.has(name)) return true;
  if (name !== "pty.execCommand" || !args || typeof args !== "object") return false;
  const command = args as { command?: string; readOnly?: boolean; background?: boolean };
  if (command.background) return false;
  if (settings.sandbox.mode === "read-only" || command.readOnly === true) return true;
  // Classification only opts into *stricter* OS isolation. It grants no approval.
  return command.readOnly !== false && settings.sandbox.mode === "workspace-write" &&
    typeof command.command === "string" && isSafeReadOnlyCommand(command.command);
}

function claim(owner: ToolOwner, name: string, args: Record<string, unknown>, settings: EngineSettings) {
  const { roots } = owner;
  const access: "read" | "write" = canRead(name, args, settings) ? "read" : "write";
  const hooks = hasToolHooks(settings);
  // Compare the host policy to itself. An inner command may temporarily
  // narrow the task mode while waiting for approval. This snapshot is only
  // for revocation checks, never for authorizing or launching a process.
  const hookPolicy = hooks && engineSettings.snapshot().settings.sandbox;
  const shell = name === "pty.execCommand" || hooks;
  // A worktree's source checkout is selectable by file and Git reads only.
  // Claiming it for a shell would serialize every sibling below .git/.
  const references = name === "pty.execCommand" ? [] : roots.reference ?? [];
  const directories = [roots.primary, ...roots.extra, ...references,
    ...(shell && access === "write" ? settings.sandbox.extraWritableRoots : [])];
  // Unavailable extra roots stay unavailable until a new request.
  const pinned = directories.map(tryCaptureDirectory);
  const paths = () => {
    if (shell || name === "fs.listRoots") {
      if (access === "write" && settings.sandbox.mode === "full-access") return;
      return pinned.map(dir => dir.real);
    }
    if (settings.sandbox.mode === "read-only" && access === "write") return;
    const root = typeof args.root === "string" ? args.root : undefined;
    try {
      if (name === "fs.readFiles" && Array.isArray(args.files)) return resolveBatchTargets(roots, args.files);
      if (name === "fs.listDir") {
        const dir = typeof args.dirPath === "string" ? args.dirPath.trim() : "";
        return [resolveSafePathInRoots(roots, root, dir || ".").fullPath];
      }
      if (name === "fs.searchCode" || name === "git.status" || name === "git.diff") {
        return [resolveSafePathInRoots(roots, root, ".").root.path];
      }
      if ((isWorkspaceWriteTool(name) || name === "fs.readFile") && typeof args.filePath === "string") {
        return [resolveSafePathInRoots(roots, root, args.filePath).fullPath];
      }
    } catch {
      // Unknown, ambiguous or external paths retain the broadest claim.
      // Only the actual adapter handles a denial or external-output review.
      return;
    }
  };
  const targets = paths();
  function stillCurrent() {
    if (!owner.current() || !pinned.every(sameDirectory)) return false;
    if (hookPolicy) {
      const live = engineSettings.snapshot().settings;
      if (!isDeepStrictEqual(live.hooks, settings.hooks) || !sameTerminalProfile(live.sandbox, hookPolicy)) return false;
    } else if (hasToolHooks(engineSettings.get())) return false;
    return isDeepStrictEqual(targets, paths());
  }
  return { access, paths: targets, stillCurrent };
}

/** The host binds these adapters after scoping, before exposing any catalog
 * to experts. Other tools (including queue waits and approvals) need no slot. */
export class SandboxToolRuntime {
  private readonly rounds = new WeakMap<AbortSignal, { stop: AbortController; jobs: Set<Promise<unknown>> }>();
  private readonly pool = new SandboxInstancePool(sandboxLimits(engineSettings.get().execution));

  configure(settings: EngineSettings) { this.pool.configure(sandboxLimits(settings.execution)); }
  snapshot() { return this.pool.snapshot(); }

  private round(signal: AbortSignal) {
    let round = this.rounds.get(signal);
    if (!round) {
      round = { stop: new AbortController(), jobs: new Set() };
      this.rounds.set(signal, round);
    }
    return round;
  }

  async closeRound(signal: AbortSignal) {
    // Keep the tombstone until the owner signal is collected. A late-built
    // catalog from the same round must never reopen it.
    const round = this.round(signal);
    round.stop.abort();
    await Promise.allSettled(round.jobs);
  }

  bind(owner: ToolOwner, name: string, tool: CoreTool): CoreTool {
    const execute = tool.execute;
    if (!execute || !(reads.has(name) || isWorkspaceWriteTool(name) || name === "pty.execCommand")) return tool;
    const identity = owner.round ?? owner.signal;
    const round = identity && this.round(identity);
    const bound: CoreTool = {
      ...tool,
      execute: async (args, context) => {
        // Delegates can have a distinct signal. Parent cancellation must stop
        // their foreground work even when the delegate is still awaiting it.
        const signals = [...new Set([owner.round, owner.signal, context?.abortSignal, round?.stop.signal]
          .filter((s): s is AbortSignal => !!s))];
        const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
        signal?.throwIfAborted();
        const settings = engineSettings.get();
        this.configure(settings);
        const reservation = claim(owner, name, args, settings);
        const job = this.pool.run({
          taskId: owner.taskId, toolCallId: context?.toolCallId, name, ...reservation, signal
        }, async () => {
          if (!reservation.stillCurrent() || !sameTerminalProfile(engineSettings.get().sandbox, settings.sandbox)) {
            return { status: "rejected", code: "PERMISSIONS_CHANGED", error: "排队期间任务、沙箱权限或目录已变化，工具未启动" };
          }
          // Read-only terminal concurrency is enforced at the OS boundary,
          // including ordinary inspection commands without a model hint.
          // Use runConfined so per-command OS isolation does not downgrade task-level shell approval authority.
          return taskSandbox.runConfined(name === "pty.execCommand" && reservation.access === "read" ? "read-only" : undefined,
            () => execute(args, context));
        });
        round?.jobs.add(job);
        try {
          return await job;
        } catch (error) {
          if (error instanceof SandboxQueueFull) return { status: "rejected", code: "SANDBOX_BUSY", error: error.message };
          throw error;
        } finally { round?.jobs.delete(job); }
      }
    };
    return independentTool(bound, args => canRead(name, args, engineSettings.get()));
  }
}
