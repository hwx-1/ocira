// Keep runtime initialization order stable while allowing index.ts to acquire
// the single-owner lock and finish the migration barrier first.
export { recoverInterruptedTaskEvents } from "./system/startup-recovery.js";
export { modelPool } from "./model-pool/gateway.js";
export { DaemonControlHub } from "./transport/ws-server.js";
export { remoteManager } from "./system/remote.js";
export { historySync } from "./system/history-sync.js";
export { pluginRuntime } from "./plugin-runtime/manager.js";
export { sharedMcpPool } from "./mcp/connection-pool.js";
export { providerRegistry } from "./model-provider-runtime/global.js";
export { distributedQueueWorker } from "./system/distributed-queue.js";
