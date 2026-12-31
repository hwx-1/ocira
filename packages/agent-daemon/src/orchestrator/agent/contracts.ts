import type { CoreMessage, CoreTool } from "ai";
import type { ExpertConfig, ExplicitReasoningEffort, ModelRetryEvent, ReasoningEffort, TaskModelOption } from "@myagent/protocol-sdk";
import type { ContextSource } from "../../context/sources.js";
import type { GroupHandoff } from "../../context/handoff-budget.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import type {
  ExecutionExpectation,
  ExecutionStopSummary,
  ExecutionTelemetry,
  FallbackRuntimeContext
} from "./governor.js";

/** 用户在客户端显式选择的模型（覆盖专家默认偏好）；strict=true 时故障不降级 */
export interface TaskModelSelection {
  reasoningEffort?: ReasoningEffort;
  preferredModelId?: string;
  strict?: boolean;
  endpointId?: string;
  /** 路由前的逻辑模型 ID；Provider 与 Auto fallback 需要它，endpointId 可能是物理通道。 */
  logicalModelId?: string;
  actualModelName?: string;
  displayName?: string;
  source?: TaskModelOption["source"];
}

/** One execution, with already-scoped tools. No scheduler, task mutation API or credentials. */
export interface AgentLoopInput {
  taskId: string;
  round: number;
  prompt: string;
  signal?: AbortSignal;
  workspaceRoot: string;
  systemPrompt: string;
  structuredHistory?: CoreMessage[];
  groupHandoff?: GroupHandoff;
  contextSources?: readonly ContextSource[];
  modelSelection?: TaskModelSelection;
  advisoryReasoningEffort?: Extract<ExplicitReasoningEffort, "low" | "medium" | "high">;
  expert: Pick<ExpertConfig, "id" | "modelPreference">;
  allowWrite: boolean;
  readOnlyGroupAnalysis?: boolean;
  tools: Record<string, CoreTool>;
  getStepTools?: () => Record<string, CoreTool>;
  expectation?: ExecutionExpectation;
  fallback?: FallbackRuntimeContext;
  onSteering?: (updates: string[]) => void;
  /** Host-only gate at a settled tool boundary. Never supplied by the model. */
  checkPrerequisite?: () => void;
  onRecovery?: (category: "model" | "connection") => void;
  shouldSummarizeReceipt?: () => boolean;
  revision?: { pending(): boolean; take(): string | undefined };
  beforeStep?: (kind?: "tool") => Promise<void>;
  node: {
    id: string;
    title: string;
    toolEventsObservable?: boolean;
    mayHaveSideEffects?: boolean;
    pendingEffects?: Set<string>;
    toolLedger?: ToolLedgerEntry[];
    requestedUserInput?: boolean;
    askedQuestionsText?: string;
  };
  broadcast: (event: Record<string, unknown>) => void;
  progress: (chunk: string, retry?: ModelRetryEvent) => void;
  consumeSteeringMessages?: (taskId: string, signal?: AbortSignal) => string[];
  consumePeerReplies?: (taskId: string, signal?: AbortSignal) => { mailId: number; body: string }[];
}

export interface AgentLoopResult {
  fullOutput: string;
  finalText: string;
  continuedBody: string;
  finishReason?: string;
  /** Structured metadata when the runtime governor or step ceiling closed tool execution. */
  executionStop?: ExecutionStopSummary;
  /** Observed step-level execution telemetry (reads, writes, failures, rejections, empty searches). */
  executionTelemetry?: ExecutionTelemetry;
}
