import fs from "node:fs";

// This is a wire format shared with the desktop host, not a general logger.
// Never attach the original exception (execFileSync also includes argv/stderr),
// a filesystem path, a SQLite statement or the process environment.
export type StartupStage =
  | "startup.config" | "startup.database" | "startup.runtime" | "startup.recovery" | "startup.ready"
  | "backup.directory_create" | "backup.directory" | "backup.identity"
  | "backup.snapshot" | "backup.database" | "backup.settings_check" | "backup.settings_source"
  | "backup.settings_write" | "backup.settings_copy" | "backup.manifest_write" | "backup.manifest"
  | "backup.cleanup";
export type StartupTool = "fs" | "sqlite" | "whoami" | "icacls" | "chmod" | "daemon";
type StartupCategory = "unknown" | "timeout" | "spawn" | "nonzero" | "invalid" | "system" | "aborted";
type SystemCategory = "unknown" | "access_denied" | "missing" | "exists" | "busy" | "no_space" | "readonly" | "timeout";
interface StartupRecord {
  stage: StartupStage;
  tool: StartupTool;
  phase: "begin" | "ok" | "failed";
  elapsedMs: number;
  category?: StartupCategory;
  system?: SystemCategory;
  exitStatus?: number;
}
type ProgressSource =
  | { stage: "startup.memory"; tool: "sqlite" }
  | { stage: "startup.recovery"; tool: "daemon" };
type StartupProgress = ProgressSource & {
  phase: "progress";
  elapsedMs: number;
  checkpoint: number;
};

let enabled = false;
export function setStartupTracing(active: boolean) {
  enabled = active;
}

function emit(record: StartupRecord | StartupProgress): void {
  if (!enabled) return;
  try {
    // Synchronous and separate from JSON-RPC: early startup may exit before
    // stderr's asynchronous queue drains, and the DB may not be writable.
    fs.writeSync(2, `OCIRA_STARTUP ${JSON.stringify(record)}\n`);
  } catch { /* unavailable stderr must not affect migration or cleanup */ }
}

/** Called only after completed work. No heartbeat, paths, record counts or identifiers. */
function startupProgress(source: ProgressSource) {
  if (!enabled) return;
  const started = performance.now();
  let sent = 0;
  let checkpoint = 0;
  return () => {
    const elapsedMs = Math.round(performance.now() - started);
    if (elapsedMs - sent < 1000) return;
    sent = elapsedMs;
    emit({ ...source, phase: "progress", elapsedMs, checkpoint: ++checkpoint });
  };
}

export function memoryMigrationProgress() {
  return startupProgress({ stage: "startup.memory", tool: "sqlite" });
}

export function workspaceRecoveryProgress() {
  return startupProgress({ stage: "startup.recovery", tool: "daemon" });
}

export class StartupFailure extends Error {
  constructor(public readonly diagnostic: StartupRecord) {
    super(diagnostic.stage.startsWith("backup.") ? "备份未完成，迁移已停止" : "本机引擎初始化失败");
    this.name = "StartupFailure";
  }
}

function systemCategory(code: unknown): SystemCategory {
  switch (code) {
    case "EACCES": case "EPERM": case "SQLITE_PERM": return "access_denied";
    case "ENOENT": case "ENOTDIR": return "missing";
    case "EEXIST": return "exists";
    case "EBUSY": case "EAGAIN": case "SQLITE_BUSY": case "SQLITE_LOCKED": return "busy";
    case "ENOSPC": case "SQLITE_FULL": return "no_space";
    case "EROFS": case "SQLITE_READONLY": return "readonly";
    case "ETIMEDOUT": return "timeout";
    default: return "unknown";
  }
}

// A command that exits 5 is not necessarily a Windows access-denied error.
// A missing status, SIGTERM or long elapsed time is not proof of a timeout.
export function startupPhase(stage: StartupStage, tool: StartupTool) {
  const start = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - start));
  emit({ stage, tool, phase: "begin", elapsedMs: 0 });
  return {
    ok: () => emit({ stage, tool, phase: "ok", elapsedMs: elapsed() }),
    fail(error: unknown, category?: StartupCategory): StartupFailure {
      if (error instanceof StartupFailure) {
        emit({ stage, tool, phase: "failed", category: "aborted", elapsedMs: elapsed() });
        return error;
      }
      const command = tool === "whoami" || tool === "icacls";
      const fields = error as { code?: unknown; status?: unknown } | null;
      const status = fields?.status;
      const exitStatus = command && typeof status === "number" && Number.isInteger(status) &&
        status >= -2147483648 && status <= 4294967295 ? status : undefined;
      const system = systemCategory(fields?.code);
      const kind = category ?? (system === "timeout" ? "timeout"
        : exitStatus !== undefined && exitStatus !== 0 ? "nonzero"
        : command && exitStatus === undefined && ["missing", "access_denied", "busy"].includes(system) ? "spawn"
        : system !== "unknown" ? "system" : "unknown");
      const record: StartupRecord = { stage, tool, phase: "failed", category: kind, system,
        elapsedMs: elapsed(), ...(exitStatus !== undefined && { exitStatus }) };
      emit(record);
      return new StartupFailure(record);
    }
  };
}

export function startupStep<T>(stage: StartupStage, tool: StartupTool, action: () => T): T {
  const phase = startupPhase(stage, tool);
  try {
    const result = action();
    phase.ok();
    return result;
  } catch (error) {
    throw phase.fail(error);
  }
}
