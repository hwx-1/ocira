import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-remote-push-"));
const project = path.join(home, "allowed");
const account = { linked: true, cloudUrl: "https://example.invalid", userId: "fixture", email: "test@example.invalid" };
const scope = { enabled: true, allowApprovals: true, allowedProjects: [project] };
const getTask = vi.fn(() => ({ workspacePath: project, extraRootsJson: "[]" }));
const send = vi.fn(async (_id: string, _message: unknown) => true);
const unregister = vi.fn();
const registrationKey = vi.fn(() => ({ token: "test", generation: 1 }));
vi.mock("ws", () => ({ WebSocket: class extends EventEmitter { static OPEN = 1 } }));
vi.mock("./cloud-session.js", () => ({
  cloudSession: {
    status: () => account, getAccessToken: async () => "test", getCloudUrl: () => "https://example.invalid"
  }
}));
vi.mock("./settings.js", () => ({ engineSettings: { get: () => ({ remote: scope }), onChange: vi.fn() } }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: { getTask } }));
vi.mock("./push.js", () => ({ pushManager: { tokenOf: () => "test", send, unregister, registrationKey } }));

let manager: typeof import("./remote.js").remoteManager;
const client = { disconnect: vi.fn() } as unknown as WebSocket;
const link = { client, attached: true, peerOnline: true, protocol: 2, session: { isReady: true } };
const task = { type: "task.finished", taskId: "task1", status: "success" };

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ revoked: true })));
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(home, "remote.json"), JSON.stringify({
    hostId: "host", account: account.email, pairings: {
      active: { v: 2, revoked: false }, online: { v: 2, revoked: false }, revoked: { v: 2, revoked: true }
    }
  }));
  manager = (await import("./remote.js")).remoteManager;
  const { links } = manager as unknown as { links: Map<string, typeof link> };
  links.set("online", link);
});

afterEach(() => {
  account.linked = true;
  account.email = "test@example.invalid";
  scope.enabled = true;
  scope.allowApprovals = true;
  send.mockClear();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

test("only the live authenticated pairing may update its token; Harmony does not accept legacy E2EE", () => {
  assert.equal(manager.canUpdatePush("online", client, true), true);
  assert.equal(manager.canUpdatePush("online", {} as WebSocket, true), false);
  assert.equal(manager.canUpdatePush("revoked", client, true), false);
  assert.equal(manager.canUpdatePush("active", client, true), false);
  link.session.isReady = false;
  assert.equal(manager.canUpdatePush("online", client, true), false);
  link.session.isReady = true;
  link.protocol = 1;
  assert.equal(manager.canUpdatePush("online", client, true), false);
  assert.equal(manager.canUpdatePush("online", client, false), true);
  link.protocol = 2;
  account.email = "other@example.invalid";
  assert.equal(manager.canUpdatePush("online", client, true), false);
});

test("only task state and allowed approvals notify offline, non-revoked devices", async () => {
  for (const type of ["approval.required", "plan.review_required", "task.finished"]) {
    await manager.notifyEvent({ ...task, type });
  }
  assert.deepEqual(send.mock.calls.map(([id]) => id), ["active", "active", "active"]);
  await manager.notifyEvent({ ...task, type: "chat.message" });
  scope.allowApprovals = false;
  await manager.notifyEvent({ ...task, type: "approval.required" });
  await manager.notifyEvent({ ...task, type: "plan.review_required" });
  assert.equal(send.mock.calls.length, 3);
});

test("disabled remote, sign-out, account switches and excluded project roots block push", async () => {
  scope.enabled = false;
  await manager.notifyEvent(task);
  scope.enabled = true;
  account.linked = false;
  await manager.notifyEvent(task);
  account.linked = true;
  account.email = "other@example.invalid";
  await manager.notifyEvent(task);
  account.email = "test@example.invalid";
  getTask.mockReturnValueOnce({ workspacePath: home, extraRootsJson: "[]" });
  await manager.notifyEvent(task);
  getTask.mockReturnValueOnce({ workspacePath: project, extraRootsJson: JSON.stringify([home]) });
  await manager.notifyEvent(task);
  assert.equal(send.mock.calls.length, 0);
});

test("Bot alerts snapshot only permitted offline pairings; permissions and registrations are rechecked", () => {
  const row = getTask() as Parameters<typeof manager.botPushTargets>[0];
  const targets = manager.botPushTargets(row, true);
  assert.deepEqual([...targets.values()], ["active"]);
  const [first] = [...targets.keys()];
  assert.match(first, /^phone:[0-9a-f]{64}$/);
  registrationKey.mockReturnValueOnce({ token: "test", generation: 2 });
  assert.equal(manager.botPushTargets(row, true).has(first), false);
  scope.allowApprovals = false;
  assert.equal(manager.botPushTargets(row, true).size, 0);
  assert.equal(manager.botPushTargets({ ...row, workspacePath: home }, false).size, 0);
  account.email = "other@example.invalid";
  assert.equal(manager.botPushTargets(row, false).size, 0);
  assert.equal(send.mock.calls.length, 0);
});

test("revoking a pairing discards its push credential and stops future notifications", async () => {
  await manager.revoke("active");
  assert.ok(unregister.mock.calls.some(([id]) => id === "active"));
  await manager.notifyEvent(task);
  assert.equal(send.mock.calls.length, 0);
});

test("relay revocation and unauthorized close clear push; transient loss preserves the registration", () => {
  const host = manager as unknown as {
    store: { hostToken: string };
    connectPairing(id: string, pairing: { v: 2 }): void;
    links: Map<string, { ws: EventEmitter }>;
  };
  host.store.hostToken = "test-only";
  scope.enabled = false; // suppress reconnect timers
  unregister.mockClear();
  for (const code of [1006, 4001, 4401]) {
    const id = "relay-" + code;
    host.connectPairing(id, { v: 2 });
    host.links.get(id)!.ws.emit("close", code);
  }
  assert.deepEqual(unregister.mock.calls, [["relay-4001"], ["relay-4401"]]);
});
