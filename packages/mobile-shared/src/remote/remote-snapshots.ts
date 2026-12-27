import { REVIEW_CAPABILITY } from "../tasks/bot-review";
import type { RemoteEngineClient } from "./remote-client";
import type { PendingApproval, ProjectInfo, TaskListSyncResult, TaskModelOption, TaskSummary } from "../lib/types";

type Desktop = Pick<RemoteEngineClient, "activePairingId" | "connected" | "capabilities" | "request">;
type Scope = { rows: TaskSummary[]; snapshotId?: string; resynced?: boolean };
type DesktopView = {
  tasks: TaskSummary[];
  archivedTasks: TaskSummary[];
  approvals: PendingApproval[];
  projects: ProjectInfo[];
  models: TaskModelOption[];
  resynced: boolean;
};

// A scope is computed from the **committed** rows that matched afterSnapshotId.
// Never mutate a shared map while the other four RPCs are still pending.
async function syncScope(client: Desktop, archived: boolean, previous: Scope): Promise<Scope> {
  const params = archived ? { limit: 30, archived: true } : {
    limit: 50, ...(client.capabilities.includes(REVIEW_CAPABILITY) && { includeBotReview: true, reviewLimit: 30 })
  };
  if (!client.capabilities.includes("remote.tasks.snapshot.v1")) {
    return { rows: (await client.request<TaskSummary[]>("task.list", params)) ?? [] };
  }
  const after = previous.snapshotId;
  const result = await client.request<TaskListSyncResult>("task.list", {
    ...params, acceptRowDelta: true, ...(after ? { afterSnapshotId: after } : {})
  });
  const { snapshotId, rows, delta, order } = result;
  if (rows) return { rows, snapshotId, resynced: Boolean(after) };
  if (!after || (!result.unchanged && !delta)) throw new Error("任务快照不完整，请刷新重试");
  if (!delta) return { rows: previous.rows, snapshotId };
  const byId = new Map(previous.rows.map((task) => [task.id, task]));
  for (const row of delta.upserts) byId.set(row.id, row);
  for (const id of delta.removes) byId.delete(id);
  const merged = order
    ? order.map((id) => byId.get(id)).filter((row): row is TaskSummary => row !== undefined)
    : [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  return { rows: merged, snapshotId };
}

export function createRemoteSnapshots() {
  let revision = 0;
  let owner: string | null = null;
  let active: Scope = { rows: [] };
  let archived: Scope = { rows: [] };
  function clear() {
    revision++;
    owner = null;
    active = { rows: [] };
    archived = { rows: [] };
  }
  async function refresh(
    account: string, client: Desktop, publish: (view: DesktopView) => void, failure: (error: unknown) => void
  ) {
    const pairing = client.activePairingId;
    if (!account || !pairing || !client.connected) return;
    const identity = JSON.stringify([account, pairing]);
    if (owner !== identity) { clear(); owner = identity; }
    const request = ++revision;
    const current = () => request === revision && client.connected && client.activePairingId === pairing;
    try {
      const [next, nextArchive, approvals, projects, models] = await Promise.all([
        syncScope(client, false, active),
        syncScope(client, true, archived),
        client.request<PendingApproval[]>("approval.list", {}),
        client.request<ProjectInfo[]>("project.list", {}),
        client.request<{ taskModels?: TaskModelOption[] }>("models.snapshot", {})
      ]);
      if (!current()) return;
      active = next;
      archived = nextArchive;
      publish({
        tasks: next.rows, archivedTasks: nextArchive.rows, approvals: approvals ?? [],
        projects: projects ?? [], models: models?.taskModels ?? [],
        resynced: Boolean(next.resynced || nextArchive.resynced)
      });
    } catch (error) {
      if (current()) failure(error);
    }
  }
  return { clear, refresh };
}
