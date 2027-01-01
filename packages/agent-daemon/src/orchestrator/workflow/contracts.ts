import type { ProtectedRun } from "../run-contract.js";
import type { CoreMessage, CoreTool } from "ai";
import type { TaskCheckReceipt, TaskInput, TurnFollowUp, DagFailure, DagExecutionPlan, DagNodeStatus, PlannedDagNode, SystemToolName } from "@myagent/protocol-sdk";
import type { ModelConnectionError } from "../../model-pool/model-retry.js";
import type { ContextSource } from "../../context/sources.js";
import type { ConversationCollaborators } from "../conversation-collaborators.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import type { TaskTurnIntent } from "../prompt-intent.js";
import type { AgentLoopInput, AgentLoopResult, TaskModelSelection } from "../agent/contracts.js";
import type { ExecutionStopSummary, ExecutionTelemetry } from "../agent/governor.js";
import type { WorkflowServices } from "./services.js";
import type { WorkflowEdits } from "./revisions.js";
import type { SuggestionSource } from "./suggestion.js";
import type { planDag, PlanArguments } from "./planner.js";
import type { ResumedWorkflow, WorkflowSnapshot } from "./resume.js";
import type { InspectTerminalJob } from "./terminal-jobs.js";
import type { TaskInterventions } from "../../system/task-reliability.js";

export interface RuntimeDagNode extends PlannedDagNode {
  recoveryActions?: TaskInterventions["actions"];
  /** Only opaque keys travel with a recovery node. */
  recheckKeys?: string[];
  status: DagNodeStatus;
  output?: string;
  deliverable?: string;
  verification?: "command" | "static" | "operation";
  error?: string;
  connectionError?: ModelConnectionError;
  retryCount: number;
  manualRetries?: number;
  previousError?: string;
  previousLedger?: ToolLedgerEntry[];
  recoveredBy?: string;
  recoveryStage?: "repair" | "retest";
  /** Diagnostic data is never part of a public, editable instruction. */
  repairDiagnostic?: string;
  skipped?: boolean;
  skippedByUser?: boolean;
  autoSkipped?: boolean;
  clarification?: boolean;
  requestedUserInput?: boolean;
  waitingForSetup?: boolean;
  setupIssue?: "permission" | "authorization";
  inspectOnly?: boolean;
  askedQuestionsText?: string;
  inputSections?: TaskInput["sections"];
  mayHaveSideEffects?: boolean;
  /** Outstanding non-read tool calls. A disconnected stream can lose their receipts. */
  pendingEffects?: Set<string>;
  /** Bound from the current user request, not from prior tool output. */
  requestedCommand?: string;
  /** A host-classified group setup needs the approved shell and reads, never a file writer. */
  environmentSetup?: { command?: string };
  /** Host-planned invocation only. The dependent probe owns version acceptance. */
  sessionCheckId?: string;
  /** Only for a dedicated Node version step bound to the original request. */
  nodeProbe?: string;
  /** A fresh-session check after a single explicit local setup script. */
  sessionSetter?: string;
  /** The user explicitly accepts diagnosing a concrete blocker as the deliverable. */
  diagnoseAuth?: boolean;
  diagnosisReportFor?: string;
  diagnosedAuth?: boolean;
  steered?: boolean;
  canWriteWorkspace?: boolean;
  canEditFiles?: boolean;
  /** Host-created continuation. No shell, delegation, native CLI writes or external actions. */
  deliveryOnly?: boolean;
  toolEventsObservable?: boolean;
  toolLedger?: ToolLedgerEntry[];
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
}

/** A node receives a bounded tool catalog, never the MCP process or credentials. */
export interface NodeToolSession {
  forNode(trace: { round: number; nodeId: string; attemptId?: string }, allowed: readonly string[] | undefined,
    permitted: () => boolean, direct?: readonly string[]): (() => Record<string, CoreTool>) | undefined;
}

/** 任务可访问的根目录：primary = 主目录（cwd / 工作树），extra = 附加根（各自独立 Git 仓库） */
export interface TaskRoots {
  primary: string;
  extra: string[];
}

export interface PlanReviewDecision {
  approved: boolean;
  feedback?: string;
}

export interface DagEngineHooks {
  inspectTerminalJob?: InspectTerminalJob;
  /** Injected per node by the plugin kernel. Legacy and standalone callers use the same built-in loop. */
  runAgentLoop?: (input: AgentLoopInput) => Promise<AgentLoopResult>;
  onFailure?: (taskId: string, signal: AbortSignal | undefined, failure: DagFailure) => void;
  onNodeProgress?: (taskId: string, signal: AbortSignal | undefined, nodes: Iterable<RuntimeDagNode>) => void;
  broadcast: (event: Record<string, unknown>) => void;
  getCollaboratorOwner?: (taskId: string, signal: AbortSignal | undefined) => string | undefined;
  getBotMcpSession?: (taskId: string, signal: AbortSignal, expertId: string) => NodeToolSession | undefined;
  getDelegationAttempt?: (taskId: string, signal: AbortSignal | undefined) => string | undefined;
  delegationMaySteer?: (taskId: string, signal: AbortSignal | undefined) => boolean;
  registerDelegation?: (taskId: string, signal: AbortSignal | undefined, swarm: EphemeralAgentSwarm) => (() => void) | undefined;
  registerWorkflow?: (taskId: string, signal: AbortSignal | undefined, round: number,
    nodes: ReadonlyMap<string, RuntimeDagNode>, options: { generated: boolean; suggest: SuggestionSource }) => WorkflowEdits | undefined;
  getRunContract?: (taskId: string) => ProtectedRun | undefined;
  getRestoredDraft?: (taskId: string, signal?: AbortSignal) => {
    before: import("../workspace-evidence.js").Snapshot;
    needsRecheck: boolean;
    count: number;
  } | undefined;
  /** Verify recorded host-side validation checks before exiting the turn so the agent can self-heal in-loop. */
  verifyWorkspaceChecks?: (taskId: string, signal?: AbortSignal) => Promise<TaskCheckReceipt[] | undefined>;
  getCheckInvocation?: (taskId: string, key: string, signal?: AbortSignal) => import("../workspace-checks.js").CheckInvocation | undefined;
  getTurnIntent?: (taskId: string, round: number) => TaskTurnIntent | undefined;
  /** Same host-only continuation as the executing root. Never used for routing or authorisation. */
  getResumeContext?: (taskId: string, round: number) => string | undefined;
  getPriorWorkflow?: (taskId: string, round: number, signal?: AbortSignal) => ResumedWorkflow | undefined;
  /** Local desktop origin checked by the host, independent of historical memory. */
  getProjectGuidance?: (taskId: string, round: number, cwd: string) => readonly ContextSource[];
  /** 可选：为多轮续跑提供结构化的历史 user/assistant 消息数组（对标 Codex 线程上下文） */
  getConversationMessages?: (taskId: string, round: number, currentTurnPrompt: string) => CoreMessage[] | undefined;
  /** Only finalize a successful root reply, before persisting and broadcasting its single answer. */
  finalizeDocuments?: (taskId: string, reply: string, signal?: AbortSignal) => Promise<string> | undefined;
  /** A durable host publishes the answer in its settlement transaction, after file and Git checks. */
  deferFinalAnswer?: boolean;
  fileAccess?: (taskId: string, signal?: AbortSignal) => import("../../sandbox/fs-safe.js").FileAccess;
  /** 可选：每轮结束（含 waiting_input / failed）时持久化本轮助手回复与工具账本 */
  onTurnCompleted?: (params: {
    signal?: AbortSignal;
    taskId: string;
    round: number;
    status: "completed" | "waiting_input" | "failed";
    /** 本轮唯一的用户可见最终答案（干净 Markdown，已剔除内部编排元信息） */
    assistantOutput: string;
    /** Host-authored receipt only. Never a fallback to the executor's proposal. */
    failureReport?: string;
    interventions?: TaskInterventions;
    workflow?: WorkflowSnapshot;
    followUp?: TurnFollowUp;
    sourceNodeId?: string;
    input?: TaskInput;
    toolSummary?: string;
    executionStop?: ExecutionStopSummary;
    executionTelemetry?: ExecutionTelemetry;
  }) => void;
  /** 可选：在工具步之间拉取用户实时纠偏（steer）消息，不中断当前推理上下文 */
  consumeSteeringMessages?: (taskId: string, signal?: AbortSignal) => string[];
  consumePeerReplies?: (taskId: string, signal?: AbortSignal) => { mailId: number; body: string }[];
  getAllSystemTools: (roots: TaskRoots, taskId: string, abortSignal?: AbortSignal, options?: { delegated?: boolean }) => Record<SystemToolName, any>;
  /** 可选：与专家能力包无关的任务级附加工具（如群任务板的认领 / 汇报），所有节点都会拿到 */
  getExtraTools?: (taskId: string) => Record<string, any>;
  /** 可选：计划人工审批；未提供时保持旧的自动执行行为 */
  reviewPlan?: (params: {
    taskId: string;
    round: number;
    plan: DagExecutionPlan;
    abortSignal?: AbortSignal;
  }) => Promise<PlanReviewDecision>;
  /** 计划批准后、执行工具初始化前的延迟准备（如工作树、项目初始化脚本） */
  prepareExecution?: (params: {
    taskId: string;
    workspaceRoot: string;
    extraRoots: string[];
    abortSignal?: AbortSignal;
  }) => Promise<{ workspaceRoot?: string; extraRoots?: string[]; promptPrefix?: string; contextOnly?: boolean } | void>;
}

export interface WorkflowInput {
  taskId: string;
  userPrompt: string;
  workspaceRoot: string;
  forcedExpertId?: string;
  modelSelection?: TaskModelSelection;
  abortSignal?: AbortSignal;
  round: number;
  extraRoots: string[];
  beforeTools?: (root: string) => void | { promptPrefix?: string } | Promise<void | { promptPrefix?: string }>;
}

export interface WorkflowHost {
  hooks: DagEngineHooks;
  services: WorkflowServices;
  collaborators: ConversationCollaborators;
  maxFixRetries: number;
  planDag(...args: PlanArguments): ReturnType<typeof planDag>;
}
