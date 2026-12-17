/**
 * Daemon ↔ cloud-relay 云历史端到端联调（临时目录 + 随机端口 + 真实 SQLite/PGlite）。
 * 运行：node scripts/cloud-history-e2e.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const requireDaemon = createRequire(new URL("../packages/agent-daemon/package.json", import.meta.url));
await import(pathToFileURL(requireDaemon.resolve("tsx")).href);

const relayHome = await fs.mkdtemp(path.join(os.tmpdir(), "myagent-e2e-relay-"));
const daemonHome = await fs.mkdtemp(path.join(os.tmpdir(), "myagent-e2e-daemon-"));
process.env.CLOUD_RELAY_HOME = relayHome;
process.env.DATABASE_URL = ""; // 本机临时 PGlite，不能接入开发者的数据库。
process.env.MYAGENT_HOME = daemonHome;
process.env.DAEMON_DB_PATH = path.join(daemonHome, "agent-daemon.db");
process.env.AUTH_JWT_SECRET = "e2e-secret-".padEnd(80, "y");

let checks = 0;
function ok(name) {
  checks++;
  console.log(`  ✓ ${name}`);
}

// ---------- 1) 启动 cloud-relay ----------
const { createDb } = await import("../apps/cloud-relay/src/db/index.ts");
const { AccountService } = await import("../apps/cloud-relay/src/auth/service.ts");
const { BillingService } = await import("../apps/cloud-relay/src/billing/service.ts");
const { AiGateway } = await import("../apps/cloud-relay/src/ai/gateway.ts");
const { ChatService } = await import("../apps/cloud-relay/src/chat/service.ts");
const { RemoteService } = await import("../apps/cloud-relay/src/remote/service.ts");
const { HistoryService } = await import("../apps/cloud-relay/src/history/service.ts");
const { AttachmentService } = await import("../apps/cloud-relay/src/attachments/service.ts");
const { ProfileService } = await import("../apps/cloud-relay/src/auth/profile-service.ts");
const { LocalPrivateObjectStore } = await import("../apps/cloud-relay/src/storage/object-store.ts");
const { createHttpServer } = await import("../apps/cloud-relay/src/http/server.ts");

const relayDb = await createDb();
const accounts = new AccountService(relayDb);
const billing = new BillingService(relayDb);
const chat = new ChatService(relayDb);
const gateway = new AiGateway(billing, chat);
const remote = new RemoteService(relayDb);
const history = new HistoryService(relayDb);
const profiles = new ProfileService(relayDb);
const objects = new LocalPrivateObjectStore(path.join(relayHome, "objects"));
const attachments = new AttachmentService(relayDb, objects, process.env.AUTH_JWT_SECRET);
const { server } = createHttpServer(accounts, billing, gateway, remote, chat, history, attachments, profiles);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const cloudUrl = `http://127.0.0.1:${server.address().port}`;

// 建号并登录（直接写入登录验证码，走真实 HTTP/JWT）
const email = "e2e@example.com";
const { createHash } = await import("node:crypto");
await relayDb.query(
  `INSERT INTO email_codes (email,purpose,code_hash,expires_at,attempts,created_at)
   VALUES ($1,'login',$2,$3,0,$4)`,
  [email, createHash("sha256").update("654321").digest("hex"), Date.now() + 600_000, Date.now()]
);
const login = await fetch(`${cloudUrl}/v1/auth/email-code/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, code: "654321", deviceName: "E2E Daemon" })
}).then((r) => r.json());
assert.ok(login.accessToken, JSON.stringify(login));
ok("cloud-relay 启动并签发云账号会话");

// ---------- 2) 播种本地 Daemon 数据 ----------
const { daemonDb } = await import("../packages/agent-daemon/src/db/sqlite.ts");
const { HistorySyncManager } = await import("../packages/agent-daemon/src/system/history-sync.ts");

const now = Date.now();
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
daemonDb.createChatSession("sess-e2e-1", "端到端会话");
for (let i = 1; i <= 12; i++) {
  daemonDb.appendChatMessage({
    sessionId: "sess-e2e-1",
    role: i % 2 === 0 ? "assistant" : "user",
    content: `第 ${i} 条消息`,
    images: i === 1 ? [`data:image/png;base64,${png}`] : undefined
  });
}
daemonDb.createChatSession("sess-e2e-archived", "已归档会话");
daemonDb.appendChatMessage({ sessionId: "sess-e2e-archived", role: "user", content: "归档内容" });
daemonDb.setChatSessionArchived("sess-e2e-archived", true);

daemonDb.createTask({
  id: "task-e2e-1",
  prompt: "端到端任务",
  workspacePath: "/tmp/e2e-workspace",
  status: "completed",
  expertId: "general-assistant"
});
daemonDb.updateTaskStatus("task-e2e-1", "completed");
for (let i = 1; i <= 30; i++) {
  daemonDb.appendTaskEvent("task-e2e-1", {
    type: "task.delta",
    text: `事件 ${i}`,
    apiKey: "should-not-leak"
  });
}
daemonDb.db
  .prepare(
    "INSERT INTO approvals (id, task_id, action_type, summary, payload, status, resolved_by, created_at, resolved_at) VALUES (?,?,?,?,?,?,?,?,?)"
  )
  .run("appr-e2e-1", "task-e2e-1", "file.write", "写入文件", JSON.stringify({ filePath: "/tmp/a.txt", token: "nope" }), "approved", "owner", now, now + 1);
ok("本地 SQLite 已播种会话/图片/任务/事件/审批");

// ---------- 3) 运行真实同步 ----------
const fakeCloud = {
  status: () => ({ linked: true, cloudUrl, userId: login.user.id, email }),
  getAccessToken: async () => login.accessToken
};
const sync = new HistorySyncManager({ homeDir: daemonHome, db: daemonDb, cloud: fakeCloud, autoStart: false });

const status1 = await sync.syncNowAndWait();
assert.equal(status1.lastError, null, String(status1.lastError));
ok("首轮同步无错误");

const authHeaders = { Authorization: `Bearer ${login.accessToken}` };
const conversations = await fetch(`${cloudUrl}/v1/history/conversations?limit=50`, { headers: authHeaders }).then((r) => r.json());
assert.equal(conversations.conversations.length, 1, JSON.stringify(conversations));
const active = conversations.conversations.find((item) => item.title === "端到端会话");
assert.equal(active.messageCount, 12);
ok("会话与消息计数正确");

const messagePage = await fetch(`${cloudUrl}/v1/history/conversations/${active.id}/messages?limit=100`, {
  headers: authHeaders
}).then((r) => r.json());
assert.equal(messagePage.messages.length, 12);
const withImage = messagePage.messages.find((m) => (m.attachments ?? []).length > 0);
assert.ok(withImage, "缺少图片附件");
const imageUrl = withImage.attachments[0].url;
const imageRes = await fetch(imageUrl.startsWith("http") ? imageUrl : `${cloudUrl}${imageUrl}`);
assert.equal(imageRes.status, 200);
const downloaded = Buffer.from(await imageRes.arrayBuffer());
assert.equal(downloaded.toString("base64"), png);
ok("图片已上传到私有存储且签名可读，内容一致");

const archived = await fetch(`${cloudUrl}/v1/history/conversations?archived=true`, { headers: authHeaders }).then((r) => r.json());
assert.equal(archived.conversations.length, 1);
ok("归档状态同步正确");

const tasks = await fetch(`${cloudUrl}/v1/history/tasks`, { headers: authHeaders }).then((r) => r.json());
assert.equal(tasks.tasks.length, 1);
const deviceId = tasks.tasks[0].deviceId;
const detail = await fetch(`${cloudUrl}/v1/history/tasks/${deviceId}/task-e2e-1`, { headers: authHeaders }).then((r) => r.json());
assert.equal(detail.task.title ?? detail.task.prompt, "端到端任务");
assert.equal(detail.approvals.length, 1);
assert.equal(detail.approvals[0].payload.token, "[redacted]");
ok("任务主记录与审批同步且秘密字段脱敏");

const events = await fetch(`${cloudUrl}/v1/history/tasks/${deviceId}/task-e2e-1/events?limit=100`, { headers: authHeaders }).then((r) => r.json());
assert.equal(events.events.length, 30);
assert.equal(events.events[0].seq, 1);
assert.equal(events.events[29].seq, 30);
assert.ok(!JSON.stringify(events.events).includes("should-not-leak"));
ok("30 条任务事件按 seq 完整同步且脱敏");

// ---------- 4) 幂等与增量 ----------
daemonDb.appendChatMessage({ sessionId: "sess-e2e-1", role: "user", content: "新增一条" });
const status2 = await sync.syncNowAndWait();
assert.equal(status2.lastError, null, String(status2.lastError));
const conversations2 = await fetch(`${cloudUrl}/v1/history/conversations?limit=50`, { headers: authHeaders }).then((r) => r.json());
assert.equal(conversations2.conversations.length, 1);
assert.equal(conversations2.conversations.find((item) => item.id === active.id).messageCount, 13);
const status3 = await sync.syncNowAndWait();
const conversations3 = await fetch(`${cloudUrl}/v1/history/conversations?limit=50`, { headers: authHeaders }).then((r) => r.json());
assert.equal(conversations3.conversations.find((item) => item.id === active.id).messageCount, 13);
ok("增量同步只新增 1 条，重复同步不产生重复");

const totalRelay = await relayDb.query("SELECT COUNT(*)::int AS n FROM chat_messages");
assert.equal(Number(totalRelay[0].n), 14);
ok("云端消息总数精确（12+1+1），无重复写入");

// ---------- 5) 本地删除 → 云端不复活 ----------
// 走与 ws-server 相同的删除路径：先记录删除墓碑，再删本地会话。
const archivedSession = daemonDb.getChatSession("sess-e2e-archived");
if (archivedSession) sync.recordConversationDelete("sess-e2e-archived", archivedSession.createdAt);
daemonDb.deleteChatSession("sess-e2e-archived");
await sync.syncNowAndWait();
const afterDelete = await fetch(`${cloudUrl}/v1/history/conversations?archived=true`, { headers: authHeaders }).then((r) => r.json());
assert.equal(afterDelete.conversations.length, 0);
await sync.syncNowAndWait();
const afterDelete2 = await fetch(`${cloudUrl}/v1/history/conversations?archived=true`, { headers: authHeaders }).then((r) => r.json());
assert.equal(afterDelete2.conversations.length, 0);
ok("本地删除传播到云端，重复扫描不复活");

await new Promise((resolve) => server.close(resolve));
await relayDb.close();
daemonDb.db.close(); // Windows 需要先释放 SQLite 的 WAL 和共享内存文件。
await fs.rm(relayHome, { recursive: true, force: true });
await fs.rm(daemonHome, { recursive: true, force: true });
console.log(`\n端到端联调通过：${checks} 组检查`);
