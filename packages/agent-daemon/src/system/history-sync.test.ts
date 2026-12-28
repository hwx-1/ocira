import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import type { CloudSyncBatchRequest, CloudSyncBatchResult } from "@myagent/protocol-sdk";
import { NamedAgentStore } from "../db/named-agent-store.js";
import type { CloudSessionStatus } from "./cloud-session.js";
import { assertPrivatePaths } from "../testing/private-permissions.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-history-sync-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "history-sync.db");

let daemonDb: typeof import("../db/sqlite.js").daemonDb;
let HistorySyncManager: typeof import("./history-sync.js").HistorySyncManager;
let sanitizeHistoryJson: typeof import("./history-sync.js").sanitizeHistoryJson;
let sanitizeTaskRoundExecution: typeof import("./history-sync.js").sanitizeTaskRoundExecution;
let sequence = 0;

beforeAll(async () => {
  ({ daemonDb } = await import("../db/sqlite.js"));
  ({ HistorySyncManager, sanitizeHistoryJson, sanitizeTaskRoundExecution } = await import("./history-sync.js"));
});

beforeEach(() => {
  daemonDb.db.exec(`
    DELETE FROM chat_messages;
    DELETE FROM chat_sessions;
    DELETE FROM task_events;
    DELETE FROM task_rounds;
    DELETE FROM task_followups;
    DELETE FROM approvals;
    DELETE FROM tasks;
  `);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface RequestRecord {
  url: string;
  authorization: string;
  body: CloudSyncBatchRequest;
}

interface UploadRecord {
  url: string;
  authorization: string;
  body: {
    deviceId: string;
    localId: string;
    kind: string;
    name?: string;
    mimeType?: string;
    data: string;
  };
}

interface FetchHarness {
  requests: RequestRecord[];
  uploads: UploadRecord[];
  /** 请求交错顺序，用于校验单批上传数量上限。 */
  sequence: string[];
}

function installFetch(
  handler?: (body: CloudSyncBatchRequest) => number | void,
  uploadHandler?: (body: UploadRecord["body"], uploads: UploadRecord[]) => number | void
): FetchHarness {
  const requests: RequestRecord[] = [];
  const uploads: UploadRecord[] = [];
  const sequence: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const authorization = String(init?.headers && (init.headers as Record<string, string>).Authorization);
    if (url.endsWith("/v1/attachments/upload")) {
      const record = { url, authorization, body } as UploadRecord;
      uploads.push(record);
      sequence.push("upload");
      const failureStatus = uploadHandler?.(record.body, uploads);
      if (failureStatus) return new Response("{}", { status: failureStatus });
      return new Response(
        JSON.stringify({ id: `att_${uploads.length}`, name: record.body.name, mimeType: record.body.mimeType, size: 8, createdAt: Date.now() }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    const syncBody = body as CloudSyncBatchRequest;
    requests.push({ url, authorization, body: syncBody });
    sequence.push("sync");
    const failureStatus = handler?.(syncBody);
    if (failureStatus) return new Response("{}", { status: failureStatus });
    const result: CloudSyncBatchResult = {
      accepted: true,
      historyRevision: syncBody.historyRevision,
      serverTime: Date.now(),
      conversations: syncBody.conversations?.length ?? 0,
      messages: syncBody.conversations?.reduce((n, item) => n + item.messages.length, 0) ?? 0,
      tasks: syncBody.tasks?.length ?? 0,
      events: syncBody.taskEvents?.reduce((n, group) => n + group.events.length, 0) ?? 0,
      tombstones: (syncBody.conversationDeletes?.length ?? 0) + (syncBody.taskDeletes?.length ?? 0)
    };
    return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { requests, uploads, sequence };
}

function fakeCloud(initialUser: string | null = "user-a") {
  let userId = initialUser;
  const status = (): CloudSessionStatus =>
    userId
      ? { linked: true, userId, cloudUrl: "https://cloud.example", accessExpiresAt: Date.now() + 3_600_000 }
      : { linked: false, cloudUrl: "" };
  return {
    status,
    getAccessToken: async () => (userId ? `token-${userId}` : null),
    setUser(next: string | null) {
      userId = next;
    }
  };
}

function makeManager(cloud = fakeCloud(), targetHome?: string) {
  const dir = targetHome ?? path.join(home, `state-${++sequence}`);
  fs.mkdirSync(dir, { recursive: true });
  const manager = new HistorySyncManager({ homeDir: dir, db: daemonDb, cloud, autoStart: false });
  return { manager, cloud, stateFile: path.join(dir, "history-sync.json") };
}

function addMessages(sessionId: string, count: number) {
  const now = Date.now();
  const insert = daemonDb.db.prepare(
    "INSERT INTO chat_messages (session_id, role, content, images, created_at) VALUES (?, 'user', ?, ?, ?)"
  );
  daemonDb.db.transaction(() => {
    for (let i = 0; i < count; i++) {
      insert.run(sessionId, `message-${i}`, JSON.stringify([`data:image/png;base64,secret-image-${i}`]), now + i);
    }
  })();
}

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 生成带真实 PNG 文件头的 dataURL；服务端会校验文件头，测试也要用合法图片。 */
function pngDataUrl(label: string): string {
  const bytes = Buffer.concat([Buffer.from(PNG_HEADER), Buffer.from(label)]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

function addImageMessage(sessionId: string, images: string[], content = "with images"): number {
  const info = daemonDb.db
    .prepare("INSERT INTO chat_messages (session_id, role, content, images, created_at) VALUES (?, 'user', ?, ?, ?)")
    .run(sessionId, content, JSON.stringify(images), Date.now());
  return Number(info.lastInsertRowid);
}

test("消息/事件分批、稳定游标、轮次追问审批与脱敏上行", async () => {
  const { requests } = installFetch();
  const { manager } = makeManager();
  daemonDb.createChatSession("cs_large", "大会话");
  addMessages("cs_large", 505);

  daemonDb.createTask({
    id: "task_1",
    prompt: "do work",
    workspacePath: "/tmp/workspace",
    execution: {
      prompt: "round prompt",
      expertId: "expert_1",
      attachmentIds: ["att_1"],
      modelChoice: { mode: "manual", modelId: "logical_1" },
      modelSelection: {
        logicalModelId: "logical_1",
        endpointId: "endpoint_safe",
        apiKey: "sk-round-secret",
        nested: { token: "should-not-upload" }
      } as never
    }
  });
  for (let i = 0; i < 1001; i++) daemonDb.appendTaskEvent("task_1", { type: "test.progress", index: i });
  daemonDb.enqueueFollowUp("task_1", { prompt: "queued question", attachmentIds: [] });
  daemonDb.createApproval({
    id: "approval_1",
    taskId: "task_1",
    actionType: "fs.writeFile",
    summary: "write",
    payload: { filePath: "/tmp/a", apiKey: "sk-approval-secret", image: "data:image/png;base64,approval-secret" }
  });
  daemonDb.resolveApproval("approval_1", true);

  const status = await manager.syncNowAndWait();
  assert.equal(status.lastError, null);
  assert.equal(status.pendingConversations, 0);
  assert.equal(status.pendingTasks, 0);
  assert.equal(status.pendingEvents, 0);

  const conversationBatches = requests.filter((request) => (request.body.conversations?.length ?? 0) > 0);
  const messageBatchSizes = conversationBatches.map((request) => request.body.conversations?.[0].messages.length ?? 0);
  assert.ok(messageBatchSizes.length >= 2);
  assert.ok(messageBatchSizes.every((size) => size > 0 && size <= 500));
  assert.equal(messageBatchSizes.reduce((sum, size) => sum + size, 0), 505);
  const allMessages = conversationBatches.flatMap((request) => request.body.conversations?.[0].messages ?? []);
  assert.equal(new Set(allMessages.map((message) => message.messageKey)).size, 505);
  assert.ok(allMessages.every((message) => message.attachments?.length === 0));
  assert.ok(!JSON.stringify(conversationBatches).includes("data:image"));

  const eventBatches = requests.filter((request) => (request.body.taskEvents?.[0].events.length ?? 0) > 0);
  const eventBatchSizes = eventBatches.map((request) => request.body.taskEvents?.[0].events.length ?? 0);
  assert.ok(eventBatchSizes.length >= 2);
  assert.ok(eventBatchSizes.every((size) => size > 0 && size <= 1000));
  const seqs = eventBatches.flatMap((request) => request.body.taskEvents?.[0].events.map((event) => event.seq) ?? []);
  assert.equal(seqs.length, 1001);
  assert.equal(new Set(seqs).size, 1001);
  assert.equal(seqs[0], 1);
  assert.equal(seqs.at(-1), 1001);

  const firstTaskBatch = requests.find((request) => request.body.tasks?.some((task) => task.taskId === "task_1"));
  assert.ok(firstTaskBatch);
  const task = firstTaskBatch.body.tasks?.[0];
  assert.equal(task?.workspacePath, "/tmp/workspace");
  assert.equal("model_endpoints" in (task ?? {}), false);
  const roundRequest = requests.find((request) => (request.body.taskRounds?.[0].rounds.length ?? 0) > 0);
  const round = roundRequest?.body.taskRounds?.[0].rounds[0].execution;
  assert.equal(round?.expertId, "expert_1");
  assert.deepEqual(round?.modelChoice, { mode: "manual", modelId: "logical_1" });
  assert.deepEqual(round?.modelSelection, { logicalModelId: "logical_1", endpointId: "endpoint_safe" });
  const approvalRequest = requests.find((request) => (request.body.taskApprovals?.[0].items.length ?? 0) > 0);
  const approval = approvalRequest?.body.taskApprovals?.[0].items[0];
  assert.equal(approval?.status, "approved");
  assert.equal(approval?.payload.apiKey, "[redacted]");
  assert.equal(approval?.payload.image, "[image omitted]");
  const followUpRequest = requests.find((request) => (request.body.taskFollowUps?.[0].items.length ?? 0) > 0);
  assert.equal(followUpRequest?.body.taskFollowUps?.[0].items[0].prompt, "queued question");
  assert.ok(requests.every((request) => request.authorization === "Bearer token-user-a"));
  assert.ok(requests.every((request) => request.url === "https://cloud.example/v1/history/sync"));
  assert.ok(requests.every((request) => Buffer.byteLength(JSON.stringify(request.body), "utf8") <= 50_000));
  assert.ok(!JSON.stringify(requests.map((request) => request.body)).includes("sk-round-secret"));
  assert.ok(!JSON.stringify(requests.map((request) => request.body)).includes("should-not-upload"));

  const requestCount = requests.length;
  const again = await manager.syncNowAndWait();
  assert.equal(again.failed, 0);
  assert.equal(requests.length, requestCount, "游标未变化时不应重复上传");
});

test("删除 tombstone 持久化，重建同 ID 也不会复活或重发删除", async () => {
  const { requests } = installFetch();
  const { manager, stateFile } = makeManager();
  daemonDb.createChatSession("cs_deleted", "delete me");
  await manager.syncNowAndWait();

  manager.recordConversationDelete("cs_deleted");
  assert.equal(daemonDb.deleteChatSession("cs_deleted"), true);
  await manager.syncNowAndWait();
  const deleteRequests = requests.filter((request) => request.body.conversationDeletes?.some((item) => item.localId === "cs_deleted"));
  assert.equal(deleteRequests.length, 1);

  // 模拟旧客户端/导入流程再次创建同一 localId；tombstone 仍应阻止上行。
  daemonDb.db
    .prepare("INSERT INTO chat_sessions (id, title, created_at, updated_at, archived_at) VALUES ('cs_deleted', 'recreated', ?, ?, NULL)")
    .run(Date.now(), Date.now());
  const beforeRecreate = requests.length;
  await manager.syncNowAndWait();
  assert.equal(requests.length, beforeRecreate);
  assert.ok(!requests.slice(beforeRecreate).some((request) => request.body.conversations?.some((item) => item.localId === "cs_deleted")));

  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.ok(persisted.accounts["user-a"].tombstones.conversations.cs_deleted.ackedAt);
  assertPrivatePaths([stateFile]);

  const reloaded = new HistorySyncManager({
    homeDir: path.dirname(stateFile),
    db: daemonDb,
    cloud: fakeCloud("user-a"),
    autoStart: false
  });
  const countBeforeReload = requests.length;
  await reloaded.syncNowAndWait();
  assert.equal(requests.length, countBeforeReload);
});

test("A/B 账号数据隔离、退出停止上行及同账号离线续传", async () => {
  const { requests } = installFetch();
  const cloud = fakeCloud("user-a");
  const { manager } = makeManager(cloud);
  daemonDb.createChatSession("cs_a", "A");
  await manager.syncNowAndWait();

  manager.beforeCloudSessionChange();
  cloud.setUser("user-b");
  manager.onCloudSessionChanged();
  daemonDb.createChatSession("cs_b", "B");
  await manager.syncNowAndWait();
  const bRequests = requests.filter((request) => request.authorization === "Bearer token-user-b");
  assert.ok(bRequests.length > 0);
  assert.ok(bRequests.every((request) => !JSON.stringify(request.body).includes("cs_a")));
  assert.ok(bRequests.some((request) => JSON.stringify(request.body).includes("cs_b")));

  const beforeSwitchBack = requests.length;
  manager.beforeCloudSessionChange();
  cloud.setUser("user-a");
  manager.onCloudSessionChanged();
  daemonDb.createChatSession("cs_a_after_return", "A after return");
  await manager.syncNowAndWait();
  const aRequestsAfterSwitch = requests.slice(beforeSwitchBack);
  assert.ok(aRequestsAfterSwitch.length > 0);
  assert.ok(aRequestsAfterSwitch.every((request) => request.authorization === "Bearer token-user-a"));
  assert.ok(aRequestsAfterSwitch.every((request) => !JSON.stringify(request.body).includes("cs_b")));

  manager.beforeCloudSessionChange();
  cloud.setUser(null);
  manager.onCloudSessionChanged();
  const whileLoggedOut = requests.length;
  daemonDb.createChatSession("cs_offline", "offline");
  await manager.syncNowAndWait();
  assert.equal(requests.length, whileLoggedOut);

  cloud.setUser("user-a");
  manager.onCloudSessionChanged();
  await manager.syncNowAndWait();
  assert.ok(
    requests
      .slice(whileLoggedOut)
      .some((request) => request.body.conversations?.some((item) => item.localId === "cs_offline"))
  );
});

test("显式登录、重启和同账号恢复均不接管登录前的无主历史", async () => {
  const { requests } = installFetch();
  const cloud = fakeCloud(null);
  const { manager, stateFile } = makeManager(cloud);
  const prior = Date.now() - 10000;
  daemonDb.db.prepare("INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES ('prior', 'local', ?, ?)")
    .run(prior, prior);
  manager.beforeCloudSessionChange();
  cloud.setUser("user-a");
  manager.onCloudSessionChanged();
  daemonDb.createChatSession("current", "new");
  await manager.syncNowAndWait();
  assert.equal(manager.canUseConversation("prior", prior), false);
  const restored = new HistorySyncManager({ homeDir: path.dirname(stateFile), cloud, db: daemonDb, autoStart: false });
  await restored.syncNowAndWait();
  assert.equal(restored.canUseConversation("prior", prior), false);
  restored.beforeCloudSessionChange();
  cloud.setUser(null);
  restored.onCloudSessionChanged();
  cloud.setUser("user-a");
  restored.onCloudSessionChanged();
  await restored.syncNowAndWait();
  assert.equal(restored.canUseConversation("prior", prior), false);
  assert.ok(requests.some(r => r.body.conversations?.some(c => c.localId === "current")));
  assert.ok(requests.every(r => !JSON.stringify(r.body).includes("prior")));
});

test("待上传按任务实际可见行计数，隔离交错序号、撤回、审批、追问及删除", async () => {
  const { requests } = installFetch();
  const cloud = fakeCloud("user-a");
  const { manager } = makeManager(cloud);
  for (const id of ["scope-a", "scope-b"]) {
    daemonDb.createTask({ id, prompt: id, workspacePath: "/tmp/workspace" });
  }
  await manager.syncNowAndWait();
  const first = daemonDb.appendTaskEvent("scope-a", { type: "qa-first" });
  const recalled = daemonDb.appendTaskEvent("scope-b", { type: "qa-recalled" });
  const next = daemonDb.appendTaskEvent("scope-a", { type: "qa-next" });
  daemonDb.db.prepare("UPDATE task_events SET recalled_at = 1 WHERE seq = ?").run(recalled);
  assert.equal(manager.getStatus().pendingEvents, 2);
  const offset = requests.length;
  assert.equal((await manager.syncNowAndWait()).pendingEvents, 0);
  const events = requests.slice(offset).flatMap(r => r.body.taskEvents?.flatMap(t => t.events.map(e => e.seq)) ?? []);
  assert.deepEqual(events, [first, next]);

  manager.recordTaskDelete("scope-a");
  await manager.syncNowAndWait();
  const deletedAt = requests.length;
  daemonDb.appendTaskEvent("scope-a", { type: "late-write" });
  daemonDb.enqueueFollowUp("scope-a", { prompt: "late", attachmentIds: [] });
  const removed = await manager.syncNowAndWait();
  assert.equal(removed.pendingEvents, 0);
  assert.equal(removed.pendingTasks, 0);
  assert.equal(requests.length, deletedAt);

  manager.beforeCloudSessionChange();
  cloud.setUser("user-b");
  manager.onCloudSessionChanged();
  daemonDb.appendTaskEvent("scope-b", { type: "private" });
  daemonDb.enqueueFollowUp("scope-b", { prompt: "private", attachmentIds: [] });
  daemonDb.createApproval({ id: "private", taskId: "scope-b", actionType: "fs.writeFile", summary: "private", payload: {} });
  const switched = await manager.syncNowAndWait();
  assert.equal(switched.pendingEvents, 0);
  assert.equal(switched.pendingTasks, 0);
  assert.equal(requests.filter(r => r.authorization === "Bearer token-user-b").length, 0);
});

test("401 保留本地数据与未确认游标，恢复后可重试", async () => {
  let deny = true;
  const { requests } = installFetch(() => (deny ? 401 : undefined));
  const { manager } = makeManager();
  daemonDb.createChatSession("cs_retry", "retry");
  addMessages("cs_retry", 1);

  const failed = await manager.syncNowAndWait();
  assert.equal(failed.failed, 1);
  assert.match(failed.lastError ?? "", /401/);
  assert.equal(failed.pendingConversations, 1);
  assert.equal(daemonDb.getChatMessages("cs_retry", 10).length, 1);

  deny = false;
  const recovered = await manager.syncNowAndWait();
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.failed, 0);
  assert.equal(recovered.pendingConversations, 0);
  assert.equal(requests.length, 2);
});

test("纯函数递归脱敏、限制图片 dataURL 与未知轮次字段", () => {
  const sanitized = sanitizeHistoryJson({
    authorization: "Bearer secret",
    nested: { apiKey: "key", safe: "ok", image: "data:image/jpeg;base64,abc" },
    list: ["data:image/png;base64,xyz", "text"]
  }) as Record<string, unknown>;
  assert.equal(sanitized.authorization, "[redacted]");
  const nested = sanitized.nested as Record<string, unknown>;
  assert.equal(nested.apiKey, "[redacted]");
  assert.equal(nested.safe, "ok");
  assert.equal(nested.image, "[image omitted]");

  const round = sanitizeTaskRoundExecution({
    prompt: "p",
    desktopOwner: "local-only",
    expertId: "e",
    unknownSecret: "remove-me",
    modelSelection: { logicalModelId: "m", actualModelName: "actual", apiKey: "key" },
    modelChoice: { mode: "auto", endpointId: "remove-me" }
  });
  assert.deepEqual(round, {
    prompt: "p",
    expertId: "e",
    modelChoice: { mode: "auto" },
    modelSelection: { logicalModelId: "m" }
  });
});

test("图片附件上传：稳定 localId、单批最多 4 张、命中缓存不重复上传", async () => {
  const { requests, uploads, sequence } = installFetch();
  const { manager, stateFile } = makeManager();
  daemonDb.createChatSession("cs_img", "带图片");
  const messageId = addImageMessage("cs_img", [0, 1, 2, 3, 4].map((index) => pngDataUrl(`img-${index}`)));

  const status = await manager.syncNowAndWait();
  assert.equal(status.lastError, null);
  assert.equal(status.pendingConversations, 0);
  assert.equal(uploads.length, 5);
  assert.deepEqual(
    uploads.map((upload) => upload.body.localId).sort(),
    [0, 1, 2, 3, 4].map((index) => `cs_img:${messageId}:${index}`).sort()
  );
  const installationId = JSON.parse(fs.readFileSync(stateFile, "utf8")).installationId;
  for (const upload of uploads) {
    assert.equal(upload.url, "https://cloud.example/v1/attachments/upload");
    assert.equal(upload.authorization, "Bearer token-user-a");
    assert.equal(upload.body.kind, "chat");
    assert.equal(upload.body.deviceId, installationId);
    assert.equal(upload.body.mimeType, "image/png");
    assert.match(upload.body.data, /^data:image\/png;base64,/);
  }
  // 任一两次 history 同步之间的上传数不超过 4。
  let uploadRun = 0;
  for (const step of sequence) {
    if (step === "upload") {
      uploadRun += 1;
      assert.ok(uploadRun <= 4);
    } else {
      uploadRun = 0;
    }
  }

  const conversation = requests
    .flatMap((request) => request.body.conversations ?? [])
    .filter((item) => item.localId === "cs_img")
    .at(-1);
  const message = conversation?.messages.find((item) => item.messageKey === String(messageId));
  assert.equal(message?.attachments?.length, 5);
  assert.deepEqual(
    message?.attachments?.map((item) => item.attachmentId),
    ["att_1", "att_2", "att_3", "att_4", "att_5"]
  );
  assert.equal(message?.attachments?.[0].size, PNG_HEADER.length + "img-0".length);
  assert.ok(!JSON.stringify(requests.map((request) => request.body)).includes("data:image"));

  const state = JSON.parse(fs.readFileSync(stateFile, "utf8")).accounts["user-a"];
  assert.equal(Object.keys(state.attachments).length, 5);
  assert.deepEqual(state.pendingAttachments, {});

  const before = requests.length + uploads.length;
  await manager.syncNowAndWait();
  assert.equal(requests.length + uploads.length, before, "重复同步不应再次上传同一图片");
});

test("附件上传失败时正文照常同步，下一轮补传附件", async () => {
  let failOnce = true;
  const { requests, uploads } = installFetch(undefined, () => {
    if (!failOnce) return undefined;
    failOnce = false;
    return 500;
  });
  const { manager } = makeManager();
  daemonDb.createChatSession("cs_att_fail", "失败重试");
  const messageId = addImageMessage("cs_att_fail", [pngDataUrl("fail-0")]);

  const first = await manager.syncNowAndWait();
  assert.equal(uploads.length, 1);
  assert.match(first.lastError ?? "", /HTTP 500/);
  assert.equal(first.failed, 0, "附件失败不计为整体同步失败");
  assert.equal(first.pendingConversations, 1);
  const firstMessage = requests
    .flatMap((request) => request.body.conversations ?? [])
    .find((item) => item.localId === "cs_att_fail")?.messages[0];
  assert.equal(firstMessage?.messageKey, String(messageId));
  assert.equal(firstMessage?.content, "with images");
  assert.deepEqual(firstMessage?.attachments, []);

  const second = await manager.syncNowAndWait();
  assert.equal(uploads.length, 2);
  assert.equal(second.lastError, null);
  assert.equal(second.pendingConversations, 0);
  const retried = requests
    .flatMap((request) => request.body.conversations ?? [])
    .filter((item) => item.localId === "cs_att_fail")
    .at(-1)
    ?.messages.find((item) => item.messageKey === String(messageId));
  assert.equal(retried?.attachments?.length, 1);
  assert.equal(retried?.attachments?.[0].localId, `cs_att_fail:${messageId}:0`);
  assert.equal(retried?.attachments?.[0].attachmentId, "att_2");
});

test("非图片 dataURL 与损坏的 images 字段被跳过", async () => {
  const { requests, uploads } = installFetch();
  const { manager } = makeManager();
  daemonDb.createChatSession("cs_skip", "跳过非图片");
  const mixedId = addImageMessage("cs_skip", [
    "data:text/plain;base64,aGVsbG8=",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:image/png;base64,bm90LXJlYWxseS1hLXBuZw==",
    pngDataUrl("real")
  ]);
  const gifId = addImageMessage("cs_skip", ["data:image/gif;base64,R0lGODlhAQABAAAAACw="], "gif only");
  daemonDb.db
    .prepare("INSERT INTO chat_messages (session_id, role, content, images, created_at) VALUES ('cs_skip', 'user', 'broken', 'not-json', ?)")
    .run(Date.now());

  await manager.syncNowAndWait();
  assert.equal(uploads.length, 2);
  assert.deepEqual(
    uploads.map((upload) => upload.body.localId),
    [`cs_skip:${mixedId}:3`, `cs_skip:${gifId}:0`]
  );
  assert.equal(uploads[1].body.mimeType, "image/gif");
  const messages = requests.flatMap((request) => request.body.conversations ?? []).flatMap((item) => item.messages);
  const mixed = messages.find((item) => item.messageKey === String(mixedId));
  assert.deepEqual(
    mixed?.attachments?.map((item) => item.localId),
    [`cs_skip:${mixedId}:3`]
  );
  assert.deepEqual(messages.find((item) => item.content === "broken")?.attachments, []);
});

test("旧状态文件缺少附件字段时按空集合处理", async () => {
  const { uploads } = installFetch();
  const dir = path.join(home, `state-legacy-${++sequence}`);
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, "history-sync.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      version: 1,
      installationId: "inst_legacy_0001",
      owners: { conversations: {}, tasks: {} },
      accounts: {
        "user-a": {
          conversations: {},
          tasks: {},
          followUps: {},
          approvals: {},
          tombstones: { conversations: {}, tasks: {} },
          lastSuccessAt: null,
          lastError: null,
          failures: 0,
          nextRetryAt: 0,
          retryDelayMs: 5_000,
          activatedAt: 0,
          lastActiveAt: 0,
          lastDeactivatedAt: null
        }
      },
      lastUserId: "user-a",
      lastDeactivatedUserId: null
    })
  );
  const manager = new HistorySyncManager({ homeDir: dir, db: daemonDb, cloud: fakeCloud("user-a"), autoStart: false });
  daemonDb.createChatSession("cs_legacy", "旧状态");
  const messageId = addImageMessage("cs_legacy", [pngDataUrl("legacy")]);

  const status = await manager.syncNowAndWait();
  assert.equal(status.lastError, null);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].body.localId, `cs_legacy:${messageId}:0`);
  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8")).accounts["user-a"];
  assert.deepEqual(persisted.pendingAttachments, {});
  assert.deepEqual(Object.keys(persisted.attachments), [`cs_legacy:${messageId}:0`]);
});

test("isolated agent pairs stay local across cloud sync, archive export and later ordinary turns", async () => {
  const { requests } = installFetch();
  const { manager } = makeManager();
  const store = new NamedAgentStore(daemonDb);
  const sessionId = "cs_mixed";
  daemonDb.addProject(home, "Project");
  daemonDb.createChatSession(sessionId, "Mixed", null, home);
  daemonDb.appendChatMessage({ sessionId, role: "user", content: "ordinary-before" });
  const run = store.create("desktop", {
    sessionId, botId: "bot_local", botName: "private-agent", requestId: "r1",
    projectPath: home, preferredModelId: null, prompt: "private-prompt"
  }, false);
  await manager.syncNowAndWait();
  store.change("desktop", run, { status: "completed", result: "private-answer" });
  daemonDb.appendChatMessage({ sessionId, role: "assistant", content: "ordinary-after" });
  const status = await manager.syncNowAndWait();
  assert.equal(status.pendingConversations, 0);
  const wire = requests.flatMap(({ body }) => body.conversations?.flatMap((c) => c.messages.map((m) => m.content)) ?? []);
  assert.deepEqual(wire, ["ordinary-before", "ordinary-after"]);
  const exported = daemonDb.readProjectConversationSources(home, 20, 20);
  assert.deepEqual(exported[0].messages.map((m) => m.text), wire);
  assert.deepEqual(daemonDb.getChatMessages(sessionId).map((m) => m.content), wire);
  assert.equal(daemonDb.getChatMessages(sessionId, 200, "desktop").length, 4);
  assert.equal(daemonDb.getChatMessages(sessionId, 200, "different").length, 2);
});

test("unconfirmed history cuts survive a restart, stay account-scoped and precede the replacement", async () => {
  const { manager, cloud, stateFile } = makeManager();
  const id = "cs_recall_retry";
  daemonDb.createChatSession(id, "retained title");
  addMessages(id, 3);
  const { requests } = installFetch();
  await manager.syncNowAndWait();
  const [, first, last] = daemonDb.getChatMessages(id, -1);
  daemonDb.recallChatMessagesFrom(id, first.id);
  const lost = installFetch(body => body.historyChanges ? 503 : undefined);
  assert.ok((await manager.syncNowAndWait()).lastError);
  const changes = lost.requests[0].body.historyChanges!;
  assert.equal(changes[0].kind, "messages");
  assert.deepEqual(changes[0], { seq: changes[0].seq, localId: id, kind: "messages",
    fromId: first.id, throughId: last.id, resetTitle: false });
  const { manager: resumed } = makeManager(cloud, path.dirname(stateFile));
  cloud.setUser("user-b");
  const retry = installFetch();
  await resumed.syncNowAndWait();
  assert.equal(retry.requests.length, 0);
  cloud.setUser("user-a");
  addMessages(id, 1);
  assert.equal((await resumed.syncNowAndWait()).lastError, null);
  assert.deepEqual(retry.requests[0].body.historyChanges, changes);
  assert.equal(retry.requests[1].body.historyRevision, changes[0].seq);
  assert.equal(retry.requests[1].body.conversations?.[0].messages.length, 1);
  assert.equal(requests.length, 1);
});

test("a legacy relay cannot silently acknowledge a recall", async () => {
  const { manager } = makeManager();
  const id = "cs_legacy_ack";
  daemonDb.createChatSession(id, "message-0");
  addMessages(id, 1);
  installFetch();
  await manager.syncNowAndWait();
  daemonDb.recallChatMessagesFrom(id, daemonDb.getChatMessages(id, -1)[0].id);
  vi.stubGlobal("fetch", async () => Response.json({ accepted: true }));
  const status = await manager.syncNowAndWait();
  assert.match(status.lastError ?? "", /未确认历史修订/);
  assert.equal(status.pendingConversations, 1);
  const { requests } = installFetch();
  assert.equal((await manager.syncNowAndWait()).lastError, null);
  assert.equal(requests[0].body.historyChanges?.[0].kind, "messages");
  assert.equal(requests[1].body.conversations?.[0].title, "新对话");
});

test("legacy reconciliation bounds keep lists, repairs deleted rows and runs only once", async () => {
  const { manager, cloud, stateFile } = makeManager();
  const id = "cs_pre_revision";
  daemonDb.createChatSession(id, "legacy");
  addMessages(id, 503);
  const taskId = "task_pre_revision";
  daemonDb.createTask({ id: taskId, prompt: "first", workspacePath: home,
    execution: { prompt: "first", attachmentIds: [] } });
  const queued = daemonDb.enqueueFollowUp(taskId, { prompt: "old", attachmentIds: [] });
  installFetch();
  assert.equal((await manager.syncNowAndWait()).lastError, null);
  const serialized = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  delete serialized.accounts["user-a"].historyRevision;
  fs.writeFileSync(stateFile, JSON.stringify(serialized));
  // Recreate a pre-upgrade snapshot after a local recall, with no journal.
  const ids = daemonDb.getChatMessages(id, -1).map(m => m.id);
  daemonDb.recallChatMessagesFrom(id, ids[501]);
  daemonDb.deleteQueuedFollowUp(taskId, queued.id);
  daemonDb.db.prepare("DELETE FROM history_changes WHERE local_id IN (?,?)").run(id, taskId);
  const { requests } = installFetch();
  const restored = () => makeManager(cloud, path.dirname(stateFile)).manager;
  assert.equal((await restored().syncNowAndWait()).lastError, null);
  const changes = requests.flatMap(r => r.body.historyChanges ?? []);
  const cuts = changes.filter(c => c.kind === "messages");
  assert.deepEqual(cuts.map(c => c.keep?.length), [500, 1]);
  assert.deepEqual(cuts.flatMap(c => c.keep!), ids.slice(0, 501));
  assert.equal(cuts[1].fromId, cuts[0].throughId + 1);
  assert.ok(cuts[1].throughId >= ids[502]);
  assert.ok(changes.some(c => c.kind === "followUp" && c.followUpId === queued.id));
  requests.length = 0;
  assert.equal((await restored().syncNowAndWait()).lastError, null);
  assert.equal(requests.length, 0);
});

test("quarantines damaged ownership and deletion records without reassigning or overwriting them", async () => {
  const { requests, uploads } = installFetch();
  const initial = makeManager();
  const source = JSON.parse(fs.readFileSync(initial.stateFile, "utf8"));
  const a = { activatedAt: 0, conversations: {}, tasks: {}, tombstones: { tasks: {}, conversations: {} } };
  const withAccount = (account: object) => JSON.stringify({ ...source, accounts: { first: account } });
  const damaged = [
    "{", "{}", "null", JSON.stringify({ ...source, version: 2 }),
    JSON.stringify({ ...source, owners: { conversations: {}, tasks: { a: "missing" } } }),
    withAccount({ ...a, relay: "http://cloud.example" }),
    withAccount({ ...a, activatedAt: "0" }),
    withAccount({ ...a, tombstones: { tasks: {}, conversations: { c: { deletedAt: 33 } } } }),
    withAccount({ ...a, tasks: { t: { eventSeq: 1 } } })
  ];
  daemonDb.createChatSession("cs_quarantined", "This must remain local");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const raw of damaged) {
    fs.writeFileSync(initial.stateFile, raw);
    const { manager, cloud, stateFile } = makeManager(fakeCloud(), path.dirname(initial.stateFile));
    assert.equal(manager.syncNow().accepted, false);
    manager.onCloudSessionChanged();
    assert.match((await manager.syncNowAndWait()).lastError ?? "", /暂停同步/);
    assert.equal(manager.canBindLegacyBots("user-a", true), false);
    assert.equal(manager.canUseTask("t", Date.now()), false);
    assert.equal(manager.canUseConversation("cs_quarantined", Date.now()), false);
    manager.beforeCloudSessionChange();
    cloud.setUser(null);
    manager.onCloudSessionChanged();
    assert.equal(manager.canUseConversation("cs_quarantined", Date.now()), false);
    assert.equal(fs.readFileSync(stateFile, "utf8"), raw);
  }
  assert.equal(requests.length + uploads.length, 0);
  assert.equal(log.mock.calls.length, damaged.length);
});

test("history uploads exclude local memory and injection metadata even in nested event or approval fields", async () => {
  const { requests } = installFetch();
  const { manager } = makeManager();
  const id = "task-memory-boundary";
  daemonDb.createTask({ id, workspacePath: "/tmp/workspace", prompt: "regular prompt" });
  const fields = {
    memoryContext: "PRIVATE_MEMORY_BODY",
    contextSources: [{ kind: "memory", text: "PRIVATE_MEMORY_RENDERED" }],
    memory_sources: ["PRIVATE_MEMORY_SOURCE"],
    memoryUsage: { injectedRevision: 3, id: "PRIVATE_MEMORY_ID" },
    memoryPolicy: { owner: "PRIVATE_MEMORY_OWNER" }
  };
  daemonDb.appendTaskEvent(id, { type: "test.progress", data: { ...fields, stage: "public-stage" } });
  daemonDb.appendTaskEvent(id, { type: "memory.updated", content: "PRIVATE_MEMORY_EVENT" });
  daemonDb.createApproval({ id: "memory-boundary-approval", taskId: id, actionType: "fs.writeFile",
    summary: "write", payload: { fields, filePath: "expected-target.txt" } });
  const result = await manager.syncNowAndWait();
  assert.equal(result.lastError, null);
  const wire = JSON.stringify(requests.map(request => request.body));
  assert.ok(wire.includes("regular prompt") && wire.includes("public-stage") && wire.includes("expected-target.txt"));
  assert.ok(!wire.includes("PRIVATE_MEMORY_") && !wire.includes("memory.updated"));
});
