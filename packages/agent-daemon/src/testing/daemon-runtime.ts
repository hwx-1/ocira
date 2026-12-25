import type { DaemonConnections } from "../transport/runtime/connections.js";
import { DaemonRuntime } from "../transport/runtime/daemon-runtime.js";

/** Import after configuring the isolated database. No listeners or background workers. */
export function createTestRuntime(overrides: Partial<DaemonConnections> = {}) {
  return new DaemonRuntime({
    transport: "ws",
    clients: new Set(),
    remotePairingIds: new WeakMap(),
    isAuthed: () => true,
    isStdio: () => false,
    agentOwner: () => undefined,
    sendTo: () => {},
    hasOnlineClients: () => true,
    ...overrides
  });
}
