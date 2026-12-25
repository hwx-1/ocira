import { distinctNickname } from "../conversation-collaborators.js";
import { preflightWriteScope } from "../../sandbox/write-scope.js";
import { createHash, randomUUID } from "node:crypto";
import type { ExpertCapability } from "@myagent/protocol-sdk";
import {
  type EphemeralAgentRole,
  type BoardTaskProgress,
  type EphemeralAgentRecord,
  type BoardTaskRecord,
  TERMINAL_TASK_STATES
} from "./contracts.js";
import { SwarmState, assertPublisherOpen, publisherScope } from "./state.js";

export function snapshot(state: SwarmState) {
  return {
    destroyed: state.destroyed,
    agents: Array.from(state.agents.values()).map((a) => ({
      id: a.id,
      collaboratorId: a.collaboratorId,
      name: a.name,
      role: a.role,
      parentAgentId: a.parentAgentId,
      depth: a.depth,
      capabilities: a.capabilities,
      status: a.status,
      currentTaskId: a.currentTaskId
    })),
    tasks: Array.from(state.tasks.values()).map((t) => ({
      id: t.id,
      title: t.title,
      publisherAgentId: t.publisherAgentId,
      assigneeAgentId: t.assigneeAgentId,
      dependsOn: [...t.dependsOn],
      writePaths: t.writePaths?.slice(),
      status: t.status,
      claimedByAgentId: t.claimedByAgentId,
      claimedByName: t.claimedByName,
      progress: t.progress.map((entry) => ({ ...entry })),
      output: t.output?.slice(-2000),
      error: t.error
    }))
  };
}

export function createAgent(state: SwarmState, params: {
  name: string;
  reuseCollaboratorId?: string;
  role?: EphemeralAgentRole;
  systemPrompt: string;
  capabilities?: ExpertCapability[];
  systemToolCeiling?: ReadonlySet<string>;
  parentAgentId: string;
  parentDepth: number;
}): EphemeralAgentRecord {
  assertPublisherOpen(state, params.parentAgentId);

  const nextDepth = params.parentDepth + 1;
  if (nextDepth > state.maxDepth) {
    throw new Error(`已达到最大协同层级（${state.maxDepth} 层），禁止继续嵌套创建子 Agent`);
  }
  // 到达最底层时强制降级为 worker，保证不会无限套娃。
  const role: EphemeralAgentRole = params.role === "lead" && nextDepth < state.maxDepth ? "lead" : "worker";
  const baseCaps = (params.capabilities?.length ? params.capabilities : ["read", "code"])
    .filter((c): c is ExpertCapability => c !== "all" && c !== "computer");
  const capabilities: ExpertCapability[] = role === "lead"
    ? [...new Set([...baseCaps, "delegate" as const])]
    : [...new Set(baseCaps.filter((c) => c !== "delegate"))];

  const preferred = params.name.trim() || "临时助手";
  const systemPrompt = params.systemPrompt.trim();
  const publisher = publisherScope(state, params.parentAgentId);
  const authority = createHash("sha256").update(JSON.stringify([publisher, nextDepth, preferred, role,
    [...capabilities].sort(), params.systemToolCeiling ? [...params.systemToolCeiling].sort() : null])).digest("hex");
  const signature = createHash("sha256").update(JSON.stringify([authority, systemPrompt])).digest("hex");
  const reserved = new Set([...state.tasks.values()].filter(t => !TERMINAL_TASK_STATES.has(t.status)).map(t => t.assigneeAgentId));
  const existing = [...state.agents.values()].find(a => a.parentAgentId === params.parentAgentId &&
    a.status === "idle" && !a.currentTaskId && !reserved.has(a.id) && state.reusable.has(a.id) &&
    state.authorities.get(a.id) === authority && (params.reuseCollaboratorId
      ? params.reuseCollaboratorId === a.collaboratorId : state.signatures.get(a.id) === signature));
  if (existing) {
    state.reusable.delete(existing.id); // reserve once; two concurrent acquisitions cannot claim the same idle slot
    existing.systemPrompt = systemPrompt;
    state.signatures.set(existing.id, signature);
    return existing;
  }
  if (state.agents.size >= state.maxAgents) {
    throw new Error(`单次任务最多创建 ${state.maxAgents} 个临时 Agent，请复用已有 Agent`);
  }
  const names = new Set([...state.agents.values()].map(a => a.name));
  const identity = nextDepth === 1 ? state.options.collaborators?.acquire(signature, { publisher, preferred, role, capabilities, authority }, names, params.reuseCollaboratorId) : undefined;
  if (params.reuseCollaboratorId && !identity) throw new Error("指定协作者不存在、忙碌，或与本次职责及权限不匹配");
  let id: string;
  do { id = "ea_" + randomUUID().slice(0, 8); } while (state.agents.has(id));
  const record: EphemeralAgentRecord = {
    id,
    name: identity?.name ?? distinctNickname(preferred, names),
    collaboratorId: identity?.id ?? id,
    resumed: identity?.resumed,
    role,
    parentAgentId: params.parentAgentId,
    depth: nextDepth,
    systemPrompt,
    capabilities,
    systemToolCeiling: params.systemToolCeiling,
    status: "idle",
    createdAt: Date.now()
  };
  state.agents.set(id, record);
  state.signatures.set(id, signature);
  state.authorities.set(id, authority);

  state.options.broadcast({
    type: "ephemeral.agent_created",
    taskId: state.options.taskId,
    agentId: record.id,
    collaboratorId: record.collaboratorId,
    name: record.name,
    role: record.role,
    parentAgentId: record.parentAgentId,
    capabilities: record.capabilities,
    depth: record.depth
  });

  state.dispatch();
  return record;
}

export function publishTask(state: SwarmState, params: {
  title: string;
  instruction: string;
  publisherAgentId: string;
  assigneeAgentId?: string;
  requiredRole?: EphemeralAgentRole;
  dependsOn?: string[];
  writePaths?: string[];
}): BoardTaskRecord {
  assertPublisherOpen(state, params.publisherAgentId);
  const publisherBoardTaskId = state.agents.get(params.publisherAgentId)?.currentTaskId;
  const dependsOn = [...(params.dependsOn ?? [])];
  if (new Set(dependsOn).size !== dependsOn.length) throw new Error("临时任务包含重复依赖");
  if (params.writePaths?.length && !state.options.workspaceRoot) throw new Error("缺少主项目，不能核对写入范围");
  const writePaths = params.writePaths && preflightWriteScope(state.options.workspaceRoot ?? "", params.writePaths);
  if (dependsOn.length > 12) throw new Error("每个临时子任务最多 12 项直接依赖，请拆分交接阶段");
  for (const depId of dependsOn) {
    const dep = state.tasks.get(depId);
    if (!dep) throw new Error(`前置依赖任务不存在: ${depId}`);
    // In-flight edges between different publishers can deadlock: a lead holds its depth
    // permit waiting for its child, while the child waits for another lead at that depth.
    if (!TERMINAL_TASK_STATES.has(dep.status) &&
        (dep.publisherAgentId !== params.publisherAgentId || dep.publisherBoardTaskId !== publisherBoardTaskId)) {
      throw new Error("不能依赖其他主控尚未结束的任务；请先由上级完成依赖安排");
    }
  }
  if (params.assigneeAgentId) {
    const target = state.agents.get(params.assigneeAgentId);
    if (!target || target.status === "destroyed" || target.parentAgentId !== params.publisherAgentId) {
      throw new Error(`指定的临时 Agent 不在本主控的下级或已销毁: ${params.assigneeAgentId}`);
    }
    if (writePaths?.length && !target.capabilities.includes("code")) throw new Error("指定 Agent 没有写入能力");
    if (params.requiredRole && target.role !== params.requiredRole) throw new Error("指定 Agent 与任务要求的角色不一致");
  }

  const id = `bt_${randomUUID()}`;
  const record: BoardTaskRecord = {
    id,
    title: params.title.trim(),
    instruction: params.instruction.trim(),
    publisherAgentId: params.publisherAgentId,
    publisherBoardTaskId,
    assigneeAgentId: params.assigneeAgentId,
    requiredRole: params.requiredRole,
    writePaths,
    dependsOn,
    status: "open",
    progress: [],
    createdAt: Date.now()
  };
  state.tasks.set(id, record);

  state.options.broadcast({
    type: "ephemeral.task_published",
    taskId: state.options.taskId,
    boardTaskId: record.id,
    title: record.title,
    publisherAgentId: record.publisherAgentId,
    assigneeAgentId: record.assigneeAgentId,
    dependsOn: record.dependsOn,
    writePaths: record.writePaths,
    timestamp: record.createdAt
  });

  state.dispatch();
  return record;
}

export function reportProgress(state: SwarmState, params: {
  boardTaskId: string;
  agentId: string;
  phase: string;
  summary: string;
  percent?: number;
}): BoardTaskProgress {
  const task = state.tasks.get(params.boardTaskId);
  const agent = state.agents.get(params.agentId);
  if (!task) throw new Error(`任务不存在: ${params.boardTaskId}`);
  if (!agent) throw new Error(`临时 Agent 不存在: ${params.agentId}`);
  if (task.status !== "running" || state.stopping.has(task.id) || task.claimedByAgentId !== agent.id || agent.currentTaskId !== task.id) {
    throw new Error("仅允许当前执行者汇报正在执行的任务");
  }

  const entry: BoardTaskProgress = {
    phase: params.phase.trim() || "进展汇报",
    summary: params.summary.trim(),
    percent: typeof params.percent === "number" ? Math.max(0, Math.min(100, Math.round(params.percent))) : undefined,
    timestamp: Date.now()
  };
  task.progress.push(entry);

  state.options.broadcast({
    type: "ephemeral.progress",
    taskId: state.options.taskId,
    boardTaskId: task.id,
    agentId: agent.id,
    agentName: agent.name,
    phase: entry.phase,
    summary: entry.summary,
    percent: entry.percent,
    timestamp: entry.timestamp
  });
  return entry;
}
