import type { CoreTool } from "ai";
import {
  expandExpertCapabilities,
  type ExpertCapability,
  type DelegatedTaskStopResult,
  type DelegatedTaskSteerResult,
  type SystemToolName
} from "@myagent/protocol-sdk";
import type { EphemeralSwarmOptions } from "./swarm/contracts.js";
import { SwarmState, canStopTask } from "./swarm/state.js";
import { snapshot, createAgent, publishTask, reportProgress } from "./swarm/board.js";
import {
  canSteerTask,
  setSteerSupported,
  steerTask,
  hasSteerInput,
  takeSteerInput,
  markSteerDelivered,
  closeSteering
} from "./swarm/steering.js";
import { revokeSteering, stopTask, destroyAgent, closePublisher, destroyAll } from "./swarm/lifecycle.js";
import { waitTasks } from "./swarm/waiting.js";
import { guardPublisherTools, drain, dispatchReadyTasks } from "./swarm/scheduler.js";
import { createToolsForAgent } from "./swarm/tools.js";

export type {
  BoardTaskProgress, BoardTaskRecord, BoardTaskStatus, EphemeralAgentRecord, EphemeralAgentRole,
  EphemeralAgentStatus, EphemeralSubagentRunnerInput, EphemeralSwarmOptions, EphemeralWorkerResult
} from "./swarm/contracts.js";

/**
 * 任务级临时多 Agent 协同运行时（一主多子 / 多主多子）：
 * - 按需创建个性化临时 Agent（不写入持久化专家库）
 * - 发布任务到任务板 → 空闲子 Agent 并发认领执行
 * - 子 Agent 阶段性汇报进度给父主控与前端 UI
 * - 任务/对话结束时自动销毁全部临时 Agent，不留僵尸状态
 */
export class EphemeralAgentSwarm {
  private readonly state: SwarmState;

  constructor(options: EphemeralSwarmOptions) {
    this.state = new SwarmState(options, () => dispatchReadyTasks(this.state), () => this.destroyAll("父任务已取消"));
    if (options.parentAbortSignal?.aborted) this.state.onParentAbort();
    else options.parentAbortSignal?.addEventListener("abort", this.state.onParentAbort, { once: true });
  }

  get createdCount() { return this.state.agents.size; }

  snapshot() {
    return snapshot(this.state);
  }

  createAgent(params: Parameters<typeof createAgent>[1]) {
    return createAgent(this.state, params);
  }

  publishTask(params: Parameters<typeof publishTask>[1]) {
    return publishTask(this.state, params);
  }

  reportProgress(params: Parameters<typeof reportProgress>[1]) {
    return reportProgress(this.state, params);
  }

  canSteerTask(boardTaskId: string): boolean {
    return canSteerTask(this.state, boardTaskId);
  }

  setSteerSupported(boardTaskId: string, supported: boolean): void {
    return setSteerSupported(this.state, boardTaskId, supported);
  }

  steerTask(boardTaskId: string, requestId: string, value: string): DelegatedTaskSteerResult {
    return steerTask(this.state, boardTaskId, requestId, value);
  }

  hasSteerInput(boardTaskId: string): boolean {
    return hasSteerInput(this.state, boardTaskId);
  }

  takeSteerInput(boardTaskId: string): Array<{ requestId: string; text: string }> {
    return takeSteerInput(this.state, boardTaskId);
  }

  markSteerDelivered(boardTaskId: string, requestIds: readonly string[]): void {
    return markSteerDelivered(this.state, boardTaskId, requestIds);
  }

  revokeSteering(): void {
    return revokeSteering(this.state);
  }

  closeSteering(boardTaskId: string): void {
    return closeSteering(this.state, boardTaskId);
  }

  canStopTask(boardTaskId: string): boolean {
    return canStopTask(this.state, boardTaskId);
  }

  stopTask(boardTaskId: string): DelegatedTaskStopResult {
    return stopTask(this.state, boardTaskId);
  }

  destroyAgent(agentId: string, reason = "主控主动销毁"): boolean {
    return destroyAgent(this.state, agentId, reason);
  }

  closePublisher(publisherAgentId: string, reason: string): void {
    return closePublisher(this.state, publisherAgentId, reason);
  }

  destroyAll(reason = "任务结束自动清理"): number {
    return destroyAll(this.state, reason);
  }

  waitTasks(params: Parameters<typeof waitTasks>[1]) {
    return waitTasks(this.state, params);
  }

  guardPublisherTools(catalog: Record<string, CoreTool>, readOnly: (name: string) => boolean): Record<string, CoreTool> {
    return guardPublisherTools(this.state, catalog, readOnly);
  }

  drain(): Promise<void> {
    return drain(this.state);
  }

  createToolsForAgent(context: Parameters<typeof createToolsForAgent>[1]) {
    return createToolsForAgent(this.state, context);
  }

  /** 根据临时 Agent 的能力包，从全量系统工具中裁剪出该 Agent 可用的工具 */
  public static filterSystemTools(
    capabilities: ExpertCapability[],
    allSystemTools: Record<SystemToolName, CoreTool>
  ): Record<string, CoreTool> {
    const allowed = expandExpertCapabilities(capabilities);
    const scoped: Record<string, CoreTool> = {};
    for (const name of allowed) {
      if (name.startsWith("agent.")) continue;
      if (allSystemTools[name]) scoped[name] = allSystemTools[name];
    }
    return scoped;
  }
}
