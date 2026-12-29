import type { CoreMessage, CoreTool } from "ai";
import type { ContextSource } from "../../context/sources.js";
import type { GroupHandoff } from "../../context/handoff-budget.js";
import type { EndpointExtraConfig, ExplicitReasoningEffort, ModelCapability, ProviderType, ReasoningEffort, TaskModelOption } from "@myagent/protocol-sdk";
import type { ProviderTaskModel } from "../../model-provider-runtime/registry.js";
import type { RetryListener } from "../model-retry.js";

export interface ProviderEndpoint {
  endpointId: string;
  logicalModelId: string;
  providerType: ProviderType;
  baseUrl?: string;
  actualModelName: string;
  apiKey: string;
  /** Only created by the local Platform session. Never hydrated from a persisted endpoint. */
  platformFetch?: typeof fetch;
  platformAccountId?: string;
  platformName?: string;
  platformModelName?: string;
  weight: number;
  enabled: boolean;
  circuitOpenUntil: number;
  consecutiveFailures: number;
  extraConfig?: EndpointExtraConfig;
  /** 官方供给通道（env / official-models.json）：用户不可删除，仅可禁用 */
  official?: boolean;
}

/** 第三方进程 Provider 的路由视图；密钥与子进程状态只由 ProviderRegistry 持有。 */
export interface ProviderRouteEndpoint {
  endpointId: string;
  logicalModelId: string;
  providerModel: ProviderTaskModel;
  enabled: true;
  circuitOpenUntil: 0;
  consecutiveFailures: 0;
}

export type CandidateEndpoint = ProviderEndpoint | ProviderRouteEndpoint;

export type ModelUsage = { promptTokens: number; completionTokens: number; totalTokens: number };

export interface ModelStreamPart {
  type: string;
  textDelta?: string;
  error?: unknown;
  usage?: ModelUsage;
  toolName?: string;
  [key: string]: unknown;
}

export interface StreamWithFallbackParams {
  /** Internal only: typed mandatory handoff and optional route-sized supporting context. */
  groupHandoff?: GroupHandoff;
  contextSources?: readonly ContextSource[];
  /** Host-only: named agent jobs never dispatch plugins, editor integrations or CLI processes. */
  isolatedTextOnly?: boolean;
  reasoningEffort?: ReasoningEffort;
  /** Best-effort intent-derived reasoning effort; applied only when user did not lock an effort and endpoint supports it. */
  advisoryReasoningEffort?: Extract<ExplicitReasoningEffort, "low" | "medium" | "high">;
  onRetry?: RetryListener;
  /** Opt in only when the consumer applies the final step replacement. */
  onBufferedReplay?: () => void;
  endpointId?: string;
  actualModelName?: string;
  source?: TaskModelOption["source"];
  traceId: string;
  expertId: string;
  tier?: ModelCapability;
  preferredModelId?: string;
  logicalModelId?: string;
  strict?: boolean;
  system: string;
  prompt?: string;
  messages?: CoreMessage[];
  temperature?: number;
  tools?: Record<string, CoreTool>;
  /** Internal Provider loop takes a new immutable, already-authorized tool snapshot each model step. */
  getStepTools?: () => Record<string, CoreTool>;
  takeSteering?: () => string | undefined;
  beforeStep?: (kind?: "tool") => Promise<void>;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  /** 本机 CLI 执行工作目录（任务节点传入 workspaceRoot/worktreePath） */
  cwd?: string;
  /** 任务节点允许本机 CLI 写入代码 */
  allowWrite?: boolean;
  readOnlyGroupAnalysis?: boolean;
  onRoute?: (info: { endpointId: string; logicalModelId: string; toolEventsObservable?: boolean }) => void;
  /** 内部：Provider 已产生文本或工具调用，禁止透明重试。 */
  onCandidateCommit?: () => void;
  /** Task loop uses one SDK step per segment so compaction can run between tool turns. */
  contextManagedSteps?: boolean;
  lastInputTokens?: number;
  onCompactingChange?: (active: boolean) => void;
  onContextCompacted?: (estimatedTokens: number) => void;
  /** Host-only identity; separate from CLI session persistence. Never sourced from arbitrary RPC fields. */
  contextOwner?: readonly ["group", string, string] | readonly ["chat", string, string, string];
  /** 本机 CLI 会话持久化控制（默认 true 保持无痕，仅用户对话设为 false 同步到客户端） */
  ephemeral?: boolean;
  ociraSessionId?: string;
  getCliSessionId?: (sessionKey: string) => string | undefined;
  onCliSessionId?: (sessionKey: string, sessionId: string) => void;
}

export function isProviderRoute(ep: CandidateEndpoint): ep is ProviderRouteEndpoint {
  return "providerModel" in ep;
}

export interface ModelStream {
  textStream: AsyncIterable<string>;
  fullStream: AsyncIterable<ModelStreamPart>;
  usage: Promise<ModelUsage | undefined>;
}
