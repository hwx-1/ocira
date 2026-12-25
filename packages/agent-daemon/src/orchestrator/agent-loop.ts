import { modelPool } from "../model-pool/gateway.js";
import type { AgentLoopInput, AgentLoopResult } from "./agent/contracts.js";
import { executeAgentLoop } from "./agent/execution.js";

export type { AgentLoopInput, AgentLoopResult, TaskModelSelection } from "./agent/contracts.js";
export { captureObservedReceipt, isReadOnlyTool } from "./agent/receipts.js";
export { retryStatus } from "./agent/progress.js";

export function runAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  return executeAgentLoop(input, modelPool);
}
