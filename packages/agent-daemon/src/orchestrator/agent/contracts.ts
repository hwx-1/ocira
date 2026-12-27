import type { CoreMessage, CoreTool } from "ai";
import type { ExpertConfig, ModelRetryEvent, ReasoningEffort, TaskModelOption } from "@myagent/protocol-sdk";
import type { ContextSource } from "../../context/sources.js";
import type { GroupHandoff } from "../../context/handoff-budget.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";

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
  expert: Pick<ExpertConfig, "id" | "modelPreference">;
  allowWrite: boolean;
  readOnlyGroupAnalysis?: boolean;
  tools: Record<string, CoreTool>;
  getStepTools?: () => Record<string, CoreTool>;
  onSteering?: (updates: string[]) => void;
  node: {
    id: string;
    title: string;
    toolEventsObservable?: boolean;
    mayHaveSideEffects?: boolean;
    toolLedger?: ToolLedgerEntry[];
    requestedUserInput?: boolean;
    askedQuestionsText?: string;
  };
  broadcast: (event: Record<string, unknown>) => void;
  progress: (chunk: string, retry?: ModelRetryEvent) => void;
  consumeSteeringMessages?: (taskId: string, signal?: AbortSignal) => string[];
}

export interface AgentLoopResult {
  fullOutput: string;
  finalText: string;
  continuedBody: string;
  finishReason?: string;
}
