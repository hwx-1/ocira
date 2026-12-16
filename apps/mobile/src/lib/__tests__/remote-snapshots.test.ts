import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteSnapshots } from "../remote-snapshots";
import type { TaskSummary } from "../types";

function desktop() {
  const requests: Array<{ method: string; params: Record<string, unknown>;
    resolve: (value: unknown) => void; reject: (value: Error) => void }> = [];
  const client = {
    connected: true, activePairingId: "one", capabilities: ["remote.tasks.snapshot.v1"],
    request<T>(method: string, params = {}) {
      return new Promise<T>((resolve, reject) => requests.push({
        method, params, resolve: (result) => resolve(result as T), reject
      }));
    }
  };
  const snapshots = createRemoteSnapshots();
  const views: Array<Parameters<Parameters<typeof snapshots.refresh>[2]>[0]> = [];
  const errors: unknown[] = [];
  const start = (account = "account-A") => {
    const done = snapshots.refresh(account, client, view => views.push(view), error => errors.push(error));
    const [active, archive, approvals, projects, models] = requests.splice(0, 5);
    function complete(id: string) {
      active.resolve({ snapshotId: id, rows: [{ id }] });
      archive.resolve({ snapshotId: id + "-old", rows: [{ id: id + "-old" }] });
      approvals.resolve([{ approvalId: id }]);
      projects.resolve([{ name: id }]);
      models.resolve({ taskModels: [{ id }] });
      return done;
    }
    return { active, archive, approvals, projects, models, complete, done };
  };
  return { client, views, errors, start, clear: snapshots.clear };
}

test("同一设备乱序刷新：快照、审批、项目和模型只提交最新完整批次", async () => {
  const d = desktop();
  await d.start().complete("base");
  const first = d.start();
  first.active.resolve({ snapshotId: "stale", rows: [{ id: "stale" }] });
  await Promise.resolve();
  const second = d.start();
  assert.equal(second.active.params.afterSnapshotId, "base");
  assert.equal(second.archive.params.afterSnapshotId, "base-old");
  await second.complete("fresh");
  await first.complete("stale");
  assert.deepEqual(d.views.map(v => v.tasks[0].id), ["base", "fresh"]);
  const latest = d.views.at(-1)!;
  assert.equal(latest.approvals[0].approvalId, "fresh");
  assert.equal(latest.projects[0].name, "fresh");
  assert.equal(latest.models[0].id, "fresh");
  const delta = d.start();
  assert.equal(delta.active.params.afterSnapshotId, "fresh");
  delta.active.resolve({ snapshotId: "next", delta: { upserts: [{ id: "added" }], removes: [] }, order: ["added", "fresh"] });
  delta.archive.resolve({ snapshotId: "old-still", unchanged: true });
  await delta.complete("next");
  assert.deepEqual(d.views.at(-1)!.tasks.map(row => row.id), ["added", "fresh"]);
  assert.equal(d.views.at(-1)!.archivedTasks[0].id, "fresh-old");
  assert.equal(d.views.at(-1)!.resynced, false);
});

test("切换配对、同 ID 切换账号、断开再连接：不复用快照，不接收迟到结果和错误", async () => {
  const d = desktop();
  await d.start().complete("A1");
  const abandoned = d.start();
  d.client.activePairingId = "two";
  const next = d.start();
  assert.equal(next.active.params.afterSnapshotId, undefined);
  await next.complete("A2");
  await abandoned.complete("old");
  const late = d.start();
  const switched = d.start("account-B");
  assert.equal(switched.archive.params.afterSnapshotId, undefined);
  await switched.complete("B2");
  late.projects.reject(new Error("上个账号的错误"));
  await late.done;
  const beforeDisconnect = d.start("account-B");
  d.clear();
  await beforeDisconnect.complete("disconnected");
  const reconnect = d.start("account-B");
  assert.equal(reconnect.active.params.afterSnapshotId, undefined);
  await reconnect.complete("reconnected");
  assert.deepEqual(d.views.map(v => v.tasks[0].id), ["A1", "A2", "B2", "reconnected"]);
  assert.deepEqual(d.errors, []);
});

test("局部失败不会使游标快进；旧宿主仍可回退为非快照列表", async () => {
  const d = desktop();
  await d.start().complete("ok");
  const broken = d.start();
  broken.models.reject(new Error("模型读取失败"));
  await broken.complete("unexpected");
  assert.equal(d.errors.length, 1);
  const retry = d.start();
  assert.equal(retry.active.params.afterSnapshotId, "ok");
  assert.equal(retry.archive.params.afterSnapshotId, "ok-old");
  await retry.complete("retry");
  d.client.capabilities = [];
  const legacy = d.start();
  assert.deepEqual(legacy.active.params, { limit: 50 });
  assert.deepEqual(legacy.archive.params, { limit: 30, archived: true });
  legacy.active.resolve([{ id: "classic" } as TaskSummary]);
  legacy.archive.resolve([]);
  await legacy.complete("fallback");
  assert.deepEqual(d.views.map(v => v.tasks[0].id), ["ok", "retry", "classic"]);
});
