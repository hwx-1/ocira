import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { BillingService } from "../src/billing/service.js";
import { HistoryService } from "../src/history/service.js";
import { DistributedQueueService } from "../src/queue/service.js";
import { CLOUD_RUNNER_DEVICE_ID, CloudFallbackExecutor } from "../src/remote/cloud-executor.js";
import { OfflineCommandService } from "../src/remote/offline-queue.js";
import { RemoteService } from "../src/remote/service.js";

async function createTestDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-relay-test-"));
  const pg = await PGlite.create({ dataDir: dir });
  const db = {
    async query(sql, params = []) {
      return (await pg.query(sql, params)).rows;
    },
    transaction(run) {
      return pg.transaction((tx) =>
        run({
          async query(sql, params = []) {
            return (await tx.query(sql, params)).rows;
          }
        })
      );
    },
    async close() {
      await pg.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)");
  const migDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../migrations");
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql") && !f.startsWith(".")).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migDir, file), "utf8");
    await pg.exec(sql);
  }
  const now = Date.now();
  await db.query(
    "INSERT INTO users (id, email, password_hash, email_verified, display_name, created_at) VALUES ($1, $2, $3, TRUE, 'Dev User', $4)",
    ["user_1", "dev@example.com", "hash", now]
  );
  return db;
}

test("Multi-host distributed queue enforces mutual exclusion, capability routing, lease failover, fencing, and dead-letter", async () => {
  const db = await createTestDb();
  try {
    const remote = new RemoteService(db);
    const queue = new DistributedQueueService(db);

    const hostMac = await remote.registerHost("user_1", { deviceName: "MacBook Pro", platform: "darwin arm64" });
    const hostLinux = await remote.registerHost("user_1", { deviceName: "Linux Box", platform: "linux x64" });

    // Ref-counted online tracking: two sockets on hostMac; closing one keeps it online
    remote.setHostOnline(hostMac.hostId, true);
    remote.setHostOnline(hostMac.hostId, true);
    remote.setHostOnline(hostMac.hostId, false);
    assert.equal(remote.isHostOnline(hostMac.hostId), true);
    remote.setHostOnline(hostMac.hostId, false);
    assert.equal(remote.isHostOnline(hostMac.hostId), false);

    // Heartbeat with capabilities & workspaces
    await queue.heartbeatHost(hostMac.hostId, {
      sandboxBackend: "seatbelt",
      sandboxConfined: true,
      maxConcurrentTasks: 4,
      activeTasks: 1,
      capabilities: ["os:darwin", "sandbox:seatbelt", "repo:web-app"],
      workspaces: [{ name: "web-app", path: "/Users/dev/web-app" }]
    });
    await queue.heartbeatHost(hostLinux.hostId, {
      sandboxBackend: "linux-bwrap",
      sandboxConfined: true,
      maxConcurrentTasks: 6,
      activeTasks: 0,
      capabilities: ["os:linux", "sandbox:linux-bwrap", "repo:web-app", "gpu"],
      workspaces: [{ name: "web-app", path: "/home/dev/web-app" }]
    });

    const hosts = await remote.listHosts("user_1");
    assert.equal(hosts.length, 2);
    assert.equal(hosts.every((h) => h.online), true);

    // Enqueue Linux-only task (capability affinity)
    const { task: linuxOnly, deduplicated } = await queue.enqueue("user_1", {
      prompt: "run linux gpu benchmark",
      requiredCapabilities: ["sandbox:linux-bwrap", "gpu"],
      workspaceHint: "web-app",
      priority: 8,
      idempotencyKey: "idem-gpu-1",
      maxAttempts: 2
    });
    assert.equal(deduplicated, false);
    const dup = await queue.enqueue("user_1", {
      prompt: "run linux gpu benchmark",
      idempotencyKey: "idem-gpu-1"
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.task.id, linuxOnly.id);

    // Mac cannot claim Linux-only task; Linux claims it
    const macMiss = await queue.claim(hostMac.hostId, "user_1", { leaseTtlMs: 10_000 });
    assert.equal(macMiss.claimed, false);
    const linuxHit = await queue.claim(hostLinux.hostId, "user_1", { leaseTtlMs: 10_000 });
    assert.equal(linuxHit.claimed, true);
    assert.equal(linuxHit.task.id, linuxOnly.id);
    assert.equal(linuxHit.leaseEpoch, 1);

    // Enqueue general task & test concurrent claim mutual exclusion across Mac and Linux
    const { task: shared } = await queue.enqueue("user_1", {
      prompt: "build shared package",
      workspaceHint: "web-app",
      priority: 5,
      maxAttempts: 2
    });
    const [claimA, claimB] = await Promise.all([
      queue.claim(hostMac.hostId, "user_1", { taskId: shared.id, leaseTtlMs: 10_000 }),
      queue.claim(hostLinux.hostId, "user_1", { taskId: shared.id, leaseTtlMs: 10_000 })
    ]);
    const winners = [claimA, claimB].filter((c) => c.claimed);
    assert.equal(winners.length, 1);
    const winner = winners[0];
    const winnerHostId = claimA.claimed ? hostMac.hostId : hostLinux.hostId;
    const otherHostId = claimA.claimed ? hostLinux.hostId : hostMac.hostId;

    // Winner marks running & renews lease
    const runningTask = await queue.markRunning(winnerHostId, shared.id, {
      leaseToken: winner.leaseToken,
      localTaskId: "task_local_abc",
      leaseTtlMs: 10_000
    });
    assert.equal(runningTask.status, "running");
    const renewed = await queue.renewLease(winnerHostId, shared.id, {
      leaseToken: winner.leaseToken,
      leaseTtlMs: 10_000
    });
    assert.equal(renewed.renewed, true);

    // Simulate winner crash: reap expired leases in the future -> auto-failover to otherHostId
    const reaped = await queue.reapExpiredLeases(Date.now() + 60_000);
    assert.equal(reaped.requeued, 2); // both linuxOnly & shared expired (attempt 1 < maxAttempts 2)

    const failover = await queue.claim(otherHostId, "user_1", { taskId: shared.id, leaseTtlMs: 10_000 });
    assert.equal(failover.claimed, true);
    assert.equal(failover.leaseEpoch, 2);
    assert.equal(failover.task.attempt, 2);

    // Fencing check: zombie original host trying to renew or complete MUST fail!
    const zombieRenew = await queue.renewLease(winnerHostId, shared.id, {
      leaseToken: winner.leaseToken,
      leaseTtlMs: 10_000
    });
    assert.equal(zombieRenew.renewed, false);
    assert.equal(zombieRenew.reason, "lease_lost");
    await assert.rejects(
      () => queue.complete(winnerHostId, shared.id, { leaseToken: winner.leaseToken, status: "completed" }),
      /fencing|租约已失效/
    );

    // New owner completes successfully
    const completed = await queue.complete(otherHostId, shared.id, {
      leaseToken: failover.leaseToken,
      status: "completed",
      resultSummary: "All tests passed on failover host"
    });
    assert.equal(completed.status, "completed");
    assert.equal(completed.resultSummary, "All tests passed on failover host");

    // Exhaust retries on linuxOnly -> dead_letter
    const retryClaim = await queue.claim(hostLinux.hostId, "user_1", { taskId: linuxOnly.id, leaseTtlMs: 10_000 });
    assert.equal(retryClaim.claimed, true);
    assert.equal(retryClaim.task.attempt, 2);
    const dead = await queue.reapExpiredLeases(Date.now() + 60_000);
    assert.equal(dead.deadLettered, 1);
    const deadTask = await queue.getForUser("user_1", linuxOnly.id);
    assert.equal(deadTask.status, "dead_letter");
  } finally {
    await db.close();
  }
});

test("Offline command mailbox persists E2EE/structured commands while host is offline and delivers on reconnect", async () => {
  const db = await createTestDb();
  try {
    const remote = new RemoteService(db);
    const offline = new OfflineCommandService(db);
    const host = await remote.registerHost("user_1", { deviceName: "Offline Laptop", platform: "darwin arm64" });

    // Enqueue offline approval + worktree apply + E2EE sealed task while host is offline
    const r1 = await offline.enqueue("user_1", {
      hostId: host.hostId,
      clientCommandId: "cmd-appr-1",
      actionType: "approval.resolve",
      targetTaskId: "task_99",
      payload: { approvalId: "appr_1", approved: true }
    });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.command.status, "pending");

    // Idempotent duplicate retry
    const r1Dup = await offline.enqueue("user_1", {
      targetTaskId: "task_99",
      hostId: host.hostId,
      clientCommandId: "cmd-appr-1",
      actionType: "approval.resolve",
      payload: { approvalId: "appr_1", approved: true }
    });
    assert.equal(r1Dup.deduplicated, true);
    assert.equal(r1Dup.command.id, r1.command.id);

    const r2 = await offline.enqueue("user_1", {
      hostId: host.hostId,
      pairingId: "pair_v2",
      actionType: "worktree.apply",
      targetTaskId: "task_99",
      sealedEnvelope: {
        v: 1,
        ephemeralPublicKeyB64: Buffer.alloc(32, 7).toString("base64"),
        ivB64: Buffer.alloc(12, 3).toString("base64"),
        ciphertextB64: Buffer.alloc(48, 9).toString("base64"),
        pairingId: "pair_v2"
      }
    });
    assert.equal(r2.command.encrypted, true);

    const r3 = await offline.enqueue("user_1", {
      hostId: host.hostId,
      actionType: "task.start",
      payload: { prompt: "to be cancelled", workspace: "/tmp" }
    });
    const cancelRes = await offline.cancelForUser("user_1", r3.command.id);
    assert.equal(cancelRes.cancelled, true);

    // Host wakes up and pulls pending commands
    const pulled = await offline.pullForHost(host.hostId, 10);
    assert.equal(pulled.length, 2);
    assert.equal(pulled[0].id, r1.command.id);
    assert.equal(pulled[1].id, r2.command.id);
    assert.equal(pulled[1].encrypted, true);
    assert.ok(pulled[1].sealedEnvelope);

    // Host ACKs first command
    const acked = await offline.ackFromHost(host.hostId, r1.command.id, {
      status: "completed",
      result: { resolved: true }
    });
    assert.equal(acked.status, "completed");
    assert.deepEqual(await offline.ackFromHost(host.hostId, r1.command.id, {
      status: "completed", result: { resolved: true }
    }), acked);
    await assert.rejects(offline.ackFromHost(host.hostId, r1.command.id, { status: "failed" }), /不同终态/);
    await assert.rejects(offline.enqueue("user_1", {
      hostId: host.hostId, clientCommandId: "cmd-appr-1", actionType: "approval.resolve",
      targetTaskId: "task_99", payload: { approvalId: "appr_1", approved: false }
    }), /不同指令/);

    // Second command was never ACKed (host disconnected again) -> maintenance requeues it after timeout
    const maint = await offline.maintenance(Date.now() + 120_000);
    assert.equal(maint.requeued, 1);
    const pulledAgain = await offline.pullForHost(host.hostId, 10);
    assert.equal(pulledAgain.length, 1);
    assert.equal(pulledAgain[0].id, r2.command.id);
  } finally {
    await db.close();
  }
});

test("Cloud fallback executor runs tasks and follow-ups with zero desktop hosts online and persists to cloud_tasks", async () => {
  const db = await createTestDb();
  try {
    const billing = new BillingService(db);
    const history = new HistoryService(db);
    const executor = new CloudFallbackExecutor(db, billing, async ({ messages }) => {
      const last = messages[messages.length - 1]?.content ?? "";
      return { content: `Cloud Answer for: ${last}`, model: "mock-cloud-model" };
    });

    const round1 = await executor.runTask("user_1", {
      prompt: "Design a distributed lease queue",
      mode: "fallback"
    });
    assert.equal(round1.status, "completed");
    assert.equal(round1.deviceId, CLOUD_RUNNER_DEVICE_ID);
    assert.equal(round1.round, 1);
    assert.equal(round1.answer, "Cloud Answer for: Design a distributed lease queue");

    const round2 = await executor.runTask("user_1", {
      taskId: round1.taskId,
      prompt: "Add fencing token details",
      mode: "fallback"
    });
    assert.equal(round2.round, 2);
    assert.equal(round2.answer, "Cloud Answer for: Add fencing token details");

    // Readable through standard Cloud History API (mobile/web zero special casing!)
    const list = await history.listTasks("user_1", { limit: 10 });
    assert.equal(list.tasks.length, 1);
    assert.equal(list.tasks[0].id, round1.taskId);
    assert.equal(list.tasks[0].deviceId, CLOUD_RUNNER_DEVICE_ID);

    const events = await history.getTaskEvents("user_1", CLOUD_RUNNER_DEVICE_ID, round1.taskId, { limit: 50 });
    assert.ok(events.events.length >= 6);
  } finally {
    await db.close();
  }
});
