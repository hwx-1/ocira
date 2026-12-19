import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { encodeBase64 } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { loadOrCreateHostKey, openOfflineCommand, sealOfflineCommand } from "./remote-e2ee.js";
import { DistributedQueueWorker } from "./distributed-queue.js";

describe("Offline E2EE sealed box, local SQLite leases, and distributed lease worker", () => {
  it("seals and opens offline commands with X25519 + HKDF-SHA256 + AES-256-GCM and rejects tampering", () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-offkey-a-"));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-offkey-b-"));
    try {
      const hostKeyA = loadOrCreateHostKey(dirA);
      const hostKeyB = loadOrCreateHostKey(dirB);
      const hostPubB64 = encodeBase64(hostKeyA.publicKey);
      const payload = JSON.stringify({
        method: "approval.resolve",
        params: { approvalId: "appr_123", approved: true }
      });

      const envelope = sealOfflineCommand(hostPubB64, "pair_1", payload);
      expect(openOfflineCommand(hostKeyA, envelope, "pair_1")).toBe(payload);

      // Wrong pairingId fails AAD/binding check
      expect(openOfflineCommand(hostKeyA, envelope, "pair_other")).toBeNull();
      // Wrong host private key fails decryption
      expect(openOfflineCommand(hostKeyB, envelope, "pair_1")).toBeNull();
      // Tampered ciphertext fails auth tag
      const rawCt = Buffer.from(envelope.ciphertextB64, "base64");
      rawCt[0] ^= 0xff;
      expect(
        openOfflineCommand(hostKeyA, { ...envelope, ciphertextB64: rawCt.toString("base64") }, "pair_1")
      ).toBeNull();
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("enforces local SQLite task lease fencing and automatic expiration reaping", () => {
    const taskId = `task_lease_${randomUUID().slice(0, 8)}`;
    daemonDb.createTask({
      id: taskId,
      prompt: "test local lease",
      workspacePath: process.cwd(),
      status: "queued",
      claimMode: "manual"
    });

    const claimed = daemonDb.claimTaskById(taskId, "worker-1", { leaseToken: "tok-1", leaseTtlMs: 30_000 });
    expect(claimed).toBe(true);
    // Second concurrent claim fails while lease is active
    expect(daemonDb.claimTaskById(taskId, "worker-2", { leaseToken: "tok-2", leaseTtlMs: 30_000 })).toBe(false);

    // Renewal fails with wrong fencing token, succeeds with valid token
    expect(daemonDb.renewTaskLease(taskId, "wrong-token", 30_000).renewed).toBe(false);
    const renewed = daemonDb.renewTaskLease(taskId, "tok-1", 30_000);
    expect(renewed.renewed).toBe(true);
    expect(renewed.leaseEpoch).toBe(1);

    // Simulate expiry by passing future timestamp to reaper
    const reaped = daemonDb.reapExpiredLocalLeases(Date.now() + 60_000);
    expect(reaped.some((item) => item.id === taskId && item.previousWorkerId === "worker-1")).toBe(true);

    // After reap, worker-2 can claim and leaseEpoch increments monotonically
    expect(daemonDb.claimTaskById(taskId, "worker-2", { leaseToken: "tok-2", leaseTtlMs: 30_000 })).toBe(true);
    const row = daemonDb.getTask(taskId);
    expect(row?.claimedBy).toBe("worker-2");
    expect(row?.leaseEpoch).toBe(2);
    expect(daemonDb.renewTaskLease(taskId, "tok-1", 30_000).renewed).toBe(false);
  });

  it("DistributedQueueWorker aborts local task immediately when lease renewal reports lease_lost (fencing)", async () => {
    const worker = new DistributedQueueWorker();
    const aborted = vi.fn();
    let completeCalled = false;
    let renewCount = 0;

    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/queue/host/claim")) {
        return new Response(
          JSON.stringify({
            claimed: true,
            leaseToken: "lease_tok_secret_1234567890",
            leaseEpoch: 1,
            leaseExpiresAt: Date.now() + 10_000,
            task: {
              id: "dtask_fence_1",
              prompt: "run tests",
              workspaceHint: null,
              requiredCapabilities: [],
              targetHostId: null,
              priority: 5,
              claimMode: "auto",
              expertId: null,
              parentTaskId: null,
              status: "leased",
              leaseOwnerHostId: "host_1",
              leaseEpoch: 1,
              leaseExpiresAt: Date.now() + 10_000,
              attempt: 1,
              maxAttempts: 3,
              localTaskId: null,
              resultSummary: null,
              errorMessage: null,
              metadata: null,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              startedAt: null,
              finishedAt: null
            }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/running")) {
        return new Response(JSON.stringify({ task: { id: "dtask_fence_1", status: "running" } }), { status: 200 });
      }
      if (url.endsWith("/renew")) {
        renewCount += 1;
        return new Response(JSON.stringify({ renewed: false, reason: "lease_lost" }), { status: 200 });
      }
      if (url.endsWith("/complete")) {
        completeCalled = true;
        return new Response(JSON.stringify({ task: { id: "dtask_fence_1", status: "completed" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    worker.bind({
      getCredentials: async () => ({ cloudUrl: "http://relay.local", hostId: "host_1", hostToken: "htok_1234567890abcdef" }),
      getAvailableSlots: () => 2,
      getActiveTaskCount: () => 0,
      startLocalTask: () => ({ localTaskId: "task_local_1", abort: aborted }),
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    const claimed = await worker.claimOne({
      cloudUrl: "http://relay.local",
      hostId: "host_1",
      hostToken: "htok_1234567890abcdef"
    });
    expect(claimed.claimed).toBe(true);
    expect(worker.status().activeLeases).toHaveLength(1);

    // Invoke private renewActiveLease directly to test immediate fencing abort without waiting 10s
    await (worker as unknown as { renewActiveLease: (c: unknown, id: string, ttl: number) => Promise<void> }).renewActiveLease(
      { cloudUrl: "http://relay.local", hostId: "host_1", hostToken: "htok_1234567890abcdef" },
      "dtask_fence_1",
      10_000
    );

    expect(renewCount).toBe(1);
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(worker.status().activeLeases).toHaveLength(0);
    expect(completeCalled).toBe(false);
    worker.stop();
  });
});
