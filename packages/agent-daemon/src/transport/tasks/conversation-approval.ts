import type { ApprovalConversation } from "@myagent/protocol-sdk";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { historySync } from "../../system/history-sync.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import type { TaskRpcContext } from "./rpc.js";

export function localApprovalOwner(rpc: TaskRpcContext): string {
  const owner = rpc.stdio && !rpc.remote && rpc.clientOwner();
  if (!owner || owner !== namedAgentOwner()) throw new Error("仅当前账户的本机桌面端可管理对话审批");
  return owner;
}

/** This lookup is for status and revocation only. A new grant must originate in a live pending approval. */
export function selectedConversation(params: Record<string, unknown>): ApprovalConversation | undefined {
  const { kind, id } = params;
  if (!id || typeof id !== "string") throw new Error("请指定当前对话");
  if (kind === "chat" || kind === "groupThread") return { kind, id };
  if (kind !== "task") throw new Error("无效的对话类型");
  const task = daemonDb.getTask(id);
  if (task && !task.archivedAt && historySync.canUseTask(id, task.createdAt)) return daemonDb.approvalConversation(task);
}

export function sameConversation(a: ApprovalConversation, b: ApprovalConversation | undefined) {
  return a.kind === b?.kind && a.id === b.id;
}

/** Local tool provenance stays in memory. A stored event or a replayed approval cannot recreate it. */
export function liveConversation(task: TaskRow, trusted: (task: TaskRow) => boolean) {
  if (!historySync.canUseTask(task.id, task.createdAt)) return;
  const scope = daemonDb.approvalConversation(task);
  if (!scope) return;
  const owner = namedAgentOwner();
  const current = () => {
    const latest = daemonDb.getTask(task.id);
    return !!latest && latest.round === task.round && latest.workspacePath === task.workspacePath &&
      latest.createdAt === task.createdAt && namedAgentOwner() === owner && trusted(latest) &&
      historySync.canUseTask(task.id, latest.createdAt) && sameConversation(scope, daemonDb.approvalConversation(latest));
  };
  const authorization = () => {
    const id = daemonDb.conversationGrant(owner, scope);
    if (id) return () => current() && daemonDb.conversationGrant(owner, scope) === id;
  };
  return { owner, scope, current, authorization };
}

export type LiveConversation = NonNullable<ReturnType<typeof liveConversation>>;
