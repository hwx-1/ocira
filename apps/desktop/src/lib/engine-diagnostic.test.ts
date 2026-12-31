import { describe, expect, it } from "vitest";
import { nativeConnectionDetail } from "./daemon-rpc";
import { engineDiagnosticText } from "./engine-diagnostic";

describe("native engine startup diagnosis", () => {
  it("only displays a confirmed migration while the native child is starting", () => {
    expect(nativeConnectionDetail({ state: "starting", memoryMigration: true }))
      .toMatchObject({ state: "connecting", memoryMigration: true });
    expect(nativeConnectionDetail({ state: "restarting", memoryMigration: true }).memoryMigration).toBe(true);
    expect(nativeConnectionDetail({ state: "starting", memoryMigration: "true" }).memoryMigration).toBeUndefined();
    expect(nativeConnectionDetail({ state: "failed", memoryMigration: true }).memoryMigration).toBeUndefined();
    expect(nativeConnectionDetail({ state: "starting", alive: true, memoryMigration: true }).memoryMigration).toBeUndefined();
  });
  it("only displays verified workspace recovery during native startup or restart", () => {
    expect(nativeConnectionDetail({ state: "starting", workspaceRecovery: true }))
      .toMatchObject({ state: "connecting", workspaceRecovery: true });
    expect(nativeConnectionDetail({ state: "restarting", workspaceRecovery: true }).workspaceRecovery).toBe(true);
    expect(nativeConnectionDetail({ state: "starting", workspaceRecovery: "true" }).workspaceRecovery).toBeUndefined();
    expect(nativeConnectionDetail({ state: "restarting", workspaceRecovery: true, alive: true }).workspaceRecovery).toBeUndefined();
    for (const state of ["open", "closed", "failed", "unknown", undefined]) {
      expect(nativeConnectionDetail({ state, workspaceRecovery: true }).workspaceRecovery).toBeUndefined();
    }
  });
  it("separates permission errors, handshake timeout and process errors without guessing from prose", () => {
    expect(engineDiagnosticText("spawn_permission")?.next).toContain("不需要关闭安全保护");
    expect(engineDiagnosticText("handshake_timeout")?.next).toContain("自动连接");
    expect(nativeConnectionDetail({ state: "failed", diagnostic: "process_exit", code: 0 })).toMatchObject({
      state: "failed", diagnostic: "process_exit", exitCode: 0
    });
    expect(nativeConnectionDetail({ state: "failed", diagnostic: "unknown", code: "5" })).toMatchObject({
      diagnostic: undefined, exitCode: undefined
    });
    expect(engineDiagnosticText("engine_locked")?.next).toContain("不会强制结束其他进程");
    expect(engineDiagnosticText("__proto__")).toBeUndefined();
  });
});

it("does not overwrite a live exit event with a stale native status snapshot", async () => {
  const { vi } = await import("vitest");
  const watchers = new Map<string, (event: { payload: unknown }) => void>();
  let replyStatus!: (value: unknown) => void;
  vi.resetModules();
  vi.stubGlobal("window", { location: { search: "" }, addEventListener: () => undefined, __TAURI_INTERNALS__: {} });
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: async (name: string, fn: (event: { payload: unknown }) => void) => {
      watchers.set(name, fn);
      return () => watchers.delete(name);
    }
  }));
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: (name: string) => name === "daemon_status"
      ? new Promise(resolve => { replyStatus = resolve; })
      : Promise.reject(new Error("unexpected " + name))
  }));
  try {
    const { daemonRpc } = await import("./daemon-rpc");
    daemonRpc.start();
    await vi.waitFor(() => expect(replyStatus).toBeTypeOf("function"));
    watchers.get("daemon-state")!({ payload: { state: "failed", diagnostic: "process_exit", code: 73 } });
    replyStatus({ state: "open", alive: true });
    await Promise.resolve();
    expect(daemonRpc.getDetail()).toMatchObject({ state: "failed", diagnostic: "process_exit", exitCode: 73 });
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.resetModules();
  }
});

it("coalesces rapid retries and ignores a late restart rejection after a new live status", async () => {
  const { vi } = await import("vitest");
  const watchers = new Map<string, (event: { payload: unknown }) => void>();
  let rejectRestart!: (error: Error) => void, restarts = 0;
  vi.resetModules();
  vi.stubGlobal("window", { location: { search: "" }, addEventListener: () => undefined, __TAURI_INTERNALS__: {} });
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: async (name: string, fn: (event: { payload: unknown }) => void) => {
      watchers.set(name, fn);
      return () => watchers.delete(name);
    }
  }));
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: (name: string) => {
      if (name === "daemon_status") return Promise.resolve({ state: "failed", diagnostic: "backup_failed", code: 73 });
      if (name !== "daemon_restart") throw new Error("unexpected operation");
      restarts++;
      return new Promise((_, reject) => { rejectRestart = reject; });
    }
  }));
  try {
    const { daemonRpc } = await import("./daemon-rpc");
    daemonRpc.start();
    await vi.waitFor(() => expect(daemonRpc.getDetail()).toMatchObject({ diagnostic: "backup_failed", exitCode: 73 }));
    daemonRpc.retryNow();
    daemonRpc.retryNow();
    expect(restarts).toBe(1);
    watchers.get("daemon-state")!({ payload: { state: "open" } });
    rejectRestart(new Error("PRIVATE/path"));
    await Promise.resolve();
    expect(daemonRpc.getDetail()).toMatchObject({ state: "open", reason: null });
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.resetModules();
  }
});
