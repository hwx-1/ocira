import type { EphemeralBoardTaskView, EphemeralSwarmAction, EphemeralSwarmView, TaskDetail, TaskSummary } from "../../lib/workspace-types";
import type { VisualNodeStatus, VisualOverview } from "./agent-visual-model";
import { dependencyState, nodeActivity } from "./execution-attention";
import { matchesExecutionNode, type ExecutionFilter } from "./execution-controls";

export type ClaimState = EphemeralBoardTaskView["status"] | VisualNodeStatus | "idle" | "destroyed";

export interface ClaimBranch {
  key: string;
  agent: string;
  role?: "worker" | "lead";
  title: string;
  state: ClaimState;
  note?: string;
  percent?: number;
  task?: EphemeralBoardTaskView;
  history?: EphemeralSwarmAction[];
  nodeId?: string;
  step?: number;
  dependencies?: string[];
}

export interface ClaimHub {
  key: string;
  publisher: string;
  parent?: string;
  round: number;
  branches: ClaimBranch[];
}

export interface ClaimOptions {
  swarm?: EphemeralSwarmView;
  detail?: TaskDetail;
  overview?: VisualOverview;
  task?: Pick<TaskSummary, "round" | "status">;
  filter?: ExecutionFilter;
  query?: string;
  round?: number | null;
}

export function claimRound({ task, overview, swarm, detail }: ClaimOptions) {
  let round = Math.max(1, task?.round ?? 1, overview?.rounds[0] ?? 1);
  if (detail) round = Math.max(round, 1 + detail.items.filter(item => item.kind === "follow_up").length);
  for (const entry of [...(swarm?.tasks ?? []), ...(swarm?.agents ?? [])]) round = Math.max(round, entry.round ?? 1);
  return round;
}

function isLiveRound(round: number, current: number, task?: ClaimOptions["task"], detail?: TaskDetail) {
  return round === current && (!task || task.status === "running") && !detail?.finished;
}

/** Claim edges show actual handoffs, not DAG dependencies or estimated progress.
 * A lead can claim several tasks, so never infer a particular parent board task from its agent id. */
export function buildClaimForest(options: ClaimOptions) {
  const { swarm, detail, overview, task, filter = "all", query = "", round = null } = options;
  const current = claimRound(options);
  const hubs = new Map<string, ClaimHub>();
  const rounds = new Set<number>();
  const agents = new Map(swarm?.agents.map(a => [a.id, a]));
  const tasks = new Map(swarm?.tasks.map(t => [t.id, t]));
  const history = new Map<string, EphemeralSwarmAction[]>();
  for (const action of swarm?.actions ?? []) {
    if (!action.boardTaskId) continue;
    const list = history.get(action.boardTaskId) ?? [];
    list.push(action);
    history.set(action.boardTaskId, list);
  }
  const activeActors = new Set<string>();
  // Old runs may give two independent actors the same nickname. Resolve once
  // per actor, before filtering; a second assignment must keep the same label.
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  const allocate = (id: string, raw: string) => {
    if (labels.has(id)) return;
    const base = raw.trim() || "协作者";
    let label = base;
    for (let i = 2; taken.has(label); i++) label = base + " · " + i;
    labels.set(id, label);
    taken.add(label);
  };
  for (const a of agents.values()) allocate(a.collaboratorId || a.id, a.name);
  for (const t of tasks.values()) if (t.claimedByAgentId && !agents.has(t.claimedByAgentId) && t.claimedByName) {
    allocate(t.claimedByAgentId, t.claimedByName);
  }
  const name = (id: string) => labels.get(agents.get(id)?.collaboratorId || id) || detail?.nodes[id]?.title || (id === "root" ? "主控" : id) || "主控";
  const add = (index: number, publisherId: string, branch: ClaimBranch) => {
    rounds.add(index);
    const command = branch.nodeId !== undefined;
    const publisher = command ? "主控" : name(publisherId);
    const parentId = command ? "" : agents.get(publisherId)?.parentAgentId;
    const parent = parentId && parentId !== publisherId ? name(parentId) : undefined;
    const key = JSON.stringify([index, command ? "dag" : "board", publisherId]);
    const status = branch.state === "open" || branch.state === "claimed" ? "pending" : branch.state;
    if (!matchesExecutionNode({
      status, round: index, title: branch.title, agentName: [parent, publisher, branch.agent].join(" "),
      nodeId: branch.nodeId ?? branch.task?.id ?? "", latestPhase: branch.note ?? ""
    }, filter, round, query)) return;
    const group = hubs.get(key) ?? { key, publisher, parent, round: index, branches: [] as ClaimBranch[] };
    group.branches.push(branch);
    hubs.set(key, group);
  };

  for (const t of tasks.values()) {
    const index = t.round ?? 1;
    const owner = t.claimedByAgentId;
    const target = owner || t.assigneeAgentId;
    if (target) activeActors.add(target);
    activeActors.add(t.publisherAgentId);
    const expired = !isLiveRound(index, current, task, detail) ||
      (swarm?.destroyed && (swarm.destroyedRound ?? 1) === index) ||
      (target && agents.get(target)?.status === "destroyed");
    const state = expired && ["running", "open", "claimed"].includes(t.status) ? "unconfirmed" : t.status;
    const agent = owner
      ? name(owner)
      : state === "open" ? target ? `待 ${name(target)} 认领` : "尚未认领"
        : target ? `指派给 ${name(target)}` : "无认领记录";
    const dependency = dependencyState(t.dependsOn, id => tasks.get(id));
    const latest = t.progress.at(-1);
    let note: string | undefined;
    if (state === "running" && latest) note = [latest.phase, latest.summary].filter(Boolean).join(" · ");
    else if (state === "failed" || state === "cancelled") note = t.error;
    else if (state === "completed") note = t.outputSummary;
    else if (state === "unconfirmed") note = "未收到子任务终态";
    if (!note && state !== "completed" && state !== "running" && dependency.kind !== "ready") {
      note = (dependency.kind === "blocked" ? "前置未交付：" : "等待前置：") + dependency.title;
    }
    const percent = state === "running" ? latest?.percent : undefined;
    add(index, t.publisherAgentId, {
      key: "board:" + t.id, title: t.title, agent, state, role: target ? agents.get(target)?.role : undefined,
      note, task: t, history: history.get(t.id), dependencies: t.dependsOn.map(id => tasks.get(id)?.title || id),
      percent: typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : undefined
    });
  }
  // Agents waiting for a first handoff should not disappear or look busy.
  for (const agent of agents.values()) {
    if (activeActors.has(agent.id)) continue;
    const index = agent.round ?? 1;
    const state = agent.status === "destroyed" ? "destroyed"
      : agent.status === "idle" && isLiveRound(index, current, task, detail) ? "idle" : "unconfirmed";
    add(index, agent.parentAgentId, {
      key: "agent:" + agent.id, agent: name(agent.id), title: agent.role === "lead" ? "子主控" : "协作者",
      role: agent.role, state
    });
  }
  // Pure DAG sessions have no explicit claim event. Keep scheduled and running nodes distinct.
  const stepByRound = new Map<number, number>();
  if (overview) for (const node of overview.nodes) {
    const step = (stepByRound.get(node.round) ?? 0) + 1;
    stepByRound.set(node.round, step);
    const state = !isLiveRound(node.round, current, task, detail) && ["running", "pending", "waiting_approval"].includes(node.status)
      ? "unconfirmed" : node.status;
    add(node.round, "", {
      key: "node:" + node.nodeId, step, agent: node.agentName, nodeId: node.nodeId, title: node.title, state,
      note: state === "unconfirmed" ? "未收到节点终态" : nodeActivity(node, overview.nodeMap)
    });
  }
  const groups = [...hubs.values()].sort((a, b) => b.round - a.round);
  return { groups, rounds: [...rounds].sort((a, b) => b - a), current };
}
