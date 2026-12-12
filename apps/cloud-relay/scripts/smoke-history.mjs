/**
 * 云端历史 HTTP 烟测：临时 PGlite + 随机端口 + 两个测试用户。
 * 运行：node --import tsx apps/cloud-relay/scripts/smoke-history.mjs（由 pnpm filter 执行）
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const home = await fs.mkdtemp(path.join(os.tmpdir(), "myagent-history-smoke-"));
process.env.CLOUD_RELAY_HOME = home;
const originalJwt = process.env.AUTH_JWT_SECRET;
process.env.AUTH_JWT_SECRET = "smoke-test-secret-".padEnd(80, "x");

// 必须在动态导入 config/db 之前设置 CLOUD_RELAY_HOME，避免误用开发者本机数据目录。
const { createDb } = await import("../src/db/index.ts");
const { AccountService } = await import("../src/auth/service.ts");
const { BillingService } = await import("../src/billing/service.ts");
const { AiGateway } = await import("../src/ai/gateway.ts");
const { ChatService } = await import("../src/chat/service.ts");
const { RemoteService } = await import("../src/remote/service.ts");
const { HistoryService } = await import("../src/history/service.ts");
const { AttachmentService } = await import("../src/attachments/service.ts");
const { ProfileService } = await import("../src/auth/profile-service.ts");
const { LocalPrivateObjectStore } = await import("../src/storage/object-store.ts");
const { createHttpServer } = await import("../src/http/server.ts");
const db = await createDb();
const accounts = new AccountService(db);
const billing = new BillingService(db);
const chat = new ChatService(db);
const gateway = new AiGateway(billing, chat);
const remote = new RemoteService(db);
const history = new HistoryService(db);
const profiles = new ProfileService(db);
const objects = new LocalPrivateObjectStore(path.join(home, "objects"));
const attachments = new AttachmentService(db, objects, process.env.AUTH_JWT_SECRET);
const { server } = createHttpServer(accounts, billing, gateway, remote, chat, history, attachments, profiles);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let checks = 0;
function ok(name) { checks++; console.log(`  ✓ ${name}`); }

async function request(method, pathname, token, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function tokenFor(email) {
  // 直接向临时库写入登录验证码，再走真实 HTTP 登录与 JWT 签发。
  const code = "123456";
  const { createHash } = await import("node:crypto");
  await db.query(
    `INSERT INTO email_codes (email,purpose,code_hash,expires_at,attempts,created_at)
     VALUES ($1,'login',$2,$3,0,$4)
     ON CONFLICT (email,purpose) DO UPDATE SET code_hash=$2,expires_at=$3,attempts=0,created_at=$4`,
    [email, createHash("sha256").update(code).digest("hex"), Date.now() + 600_000, Date.now()]
  );
  const result = await request("POST", "/v1/auth/email-code/login", null, { email, code, deviceName: "smoke" });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  return result.json.accessToken;
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

try {
  const tokenA = await tokenFor("history-a@example.com");
  const tokenB = await tokenFor("history-b@example.com");
  ok("两个测试账号可登录");

  const now = Date.now();
  const conversation = {
    localId: "local-chat-1",
    title: "桌面历史",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    messages: Array.from({ length: 205 }, (_, i) => ({
      messageKey: String(i + 1),
      role: i % 2 === 0 ? "user" : "assistant",
      content: `消息 ${i + 1}`,
      createdAt: now + i
    }))
  };
  const batch = {
    installationId: "inst-smoke-a",
    deviceName: "Smoke Desktop",
    platform: "darwin",
    conversations: [conversation],
    tasks: [{
      taskId: "task-1",
      prompt: "完整任务",
      workspacePath: "/private/demo",
      status: "completed",
      createdAt: now,
      updatedAt: now + 10
    }],
    taskEvents: [{
      taskId: "task-1",
      events: Array.from({ length: 25 }, (_, i) => ({
        seq: i + 1,
        createdAt: now + i,
        event: { type: "task.delta", text: `e${i + 1}`, apiKey: "must-redact" }
      }))
    }]
  };
  for (let i = 0; i < 3; i++) {
    const result = await request("POST", "/v1/history/sync", tokenA, batch);
    assert.equal(result.status, 200, JSON.stringify(result.json));
  }
  ok("同一批次连续同步 3 次成功");

  const list = await request("GET", "/v1/history/conversations?limit=50", tokenA);
  assert.equal(list.status, 200);
  assert.equal(list.json.conversations.length, 1);
  const conversationId = list.json.conversations[0].id;
  const allMessages = await db.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE conversation_id=$1", [conversationId]);
  assert.equal(Number(allMessages[0].n), 205);
  ok("205 条消息完整保留且幂等");

  const page1 = await request("GET", `/v1/history/conversations/${conversationId}/messages?limit=100`, tokenA);
  assert.equal(page1.json.messages.length, 100);
  assert.equal(page1.json.hasMore, true);
  const page2 = await request("GET", `/v1/history/conversations/${conversationId}/messages?limit=100&before=${encodeURIComponent(page1.json.nextCursor)}`, tokenA);
  assert.equal(page2.json.messages.length, 100);
  const page3 = await request("GET", `/v1/history/conversations/${conversationId}/messages?limit=100&before=${encodeURIComponent(page2.json.nextCursor)}`, tokenA);
  assert.equal(page3.json.messages.length, 5);
  const ids = [...page1.json.messages, ...page2.json.messages, ...page3.json.messages].map((m) => m.messageKey);
  assert.equal(new Set(ids).size, 205);
  ok("游标分页无重复无遗漏");

  const denied = await request("GET", `/v1/history/conversations/${conversationId}/messages`, tokenB);
  assert.equal(denied.status, 404);
  const tasks = await request("GET", "/v1/history/tasks", tokenA);
  assert.equal(tasks.json.tasks.length, 1);
  const task = await request("GET", "/v1/history/tasks/inst-smoke-a/task-1", tokenA);
  assert.equal(task.status, 200);
  const events = await request("GET", "/v1/history/tasks/inst-smoke-a/task-1/events?limit=100", tokenA);
  assert.equal(events.json.events.length, 25);
  assert.ok(!JSON.stringify(events.json).includes("must-redact"));
  const deniedTask = await request("GET", "/v1/history/tasks/inst-smoke-a/task-1", tokenB);
  assert.equal(deniedTask.status, 404);
  ok("任务/事件可读、脱敏且跨用户隔离");

  const uploaded = await request("POST", "/v1/attachments/upload", tokenA, {
    deviceId: "inst-smoke-a", localId: "img-1", kind: "chat", mimeType: "image/png", data: png
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
  const attachmentId = uploaded.json.id;
  const url = await request("GET", `/v1/attachments/${attachmentId}/url`, tokenA);
  assert.equal(url.status, 200);
  const content = await fetch(base + url.json.url);
  assert.equal(content.status, 200);
  assert.equal(Buffer.from(await content.arrayBuffer()).length > 0, true);
  const deniedUrl = await request("GET", `/v1/attachments/${attachmentId}/url`, tokenB);
  assert.equal(deniedUrl.status, 404);
  const badSignature = await fetch(base + url.json.url.replace(/signature=[^&]+/, "signature=bad"));
  assert.equal(badSignature.status, 401);
  ok("私有图片可签名读取，他人与错误签名被拒绝");

  const patch = await request("PATCH", "/v1/auth/me", tokenA, { displayName: " Smoke User " });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.displayName, "Smoke User");
  ok("昵称更新成功");

  const removed = await request("DELETE", `/v1/history/conversations/${conversationId}`, tokenA);
  assert.equal(removed.status, 200);
  const resurrect = await request("POST", "/v1/history/sync", tokenA, batch);
  assert.equal(resurrect.status, 200);
  const after = await request("GET", "/v1/history/conversations", tokenA);
  assert.equal(after.json.conversations.length, 0);
  ok("删除后旧批次不会复活会话");

  // ---------- 回归：审查发现的缺陷 ----------
  // 1) 大图请求体上限（>64KB 应被接收，证明 bodyLimit 已接线）
  const bigImage = Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(200 * 1024, 7)]);
  const bigUpload = await request("POST", "/v1/attachments/upload", tokenA, {
    deviceId: "inst-smoke-a", localId: "img-big", kind: "chat", mimeType: "image/png",
    data: bigImage.toString("base64")
  });
  assert.equal(bigUpload.status, 200, JSON.stringify(bigUpload.json));
  ok("大图上传未被 64KB 默认上限误伤");

  // 2) CORS 预检放行 PATCH
  const preflight = await fetch(base + "/v1/history/conversations/x", {
    method: "OPTIONS",
    headers: { Origin: "http://localhost:3000", "Access-Control-Request-Method": "PATCH" }
  });
  assert.ok(
    (preflight.headers.get("access-control-allow-methods") ?? "").includes("PATCH"),
    preflight.headers.get("access-control-allow-methods")
  );
  ok("CORS 预检包含 PATCH");

  // 3) 只改标题不会清空归档状态
  const archiveBatch = {
    installationId: "inst-smoke-a",
    conversations: [{
      localId: "local-arch", title: "待归档", createdAt: Date.now(), updatedAt: Date.now(), archivedAt: Date.now(),
      messages: [{ messageKey: "a1", role: "user", content: "hi", createdAt: Date.now() }]
    }]
  };
  assert.equal((await request("POST", "/v1/history/sync", tokenA, archiveBatch)).status, 200);
  const archivedList = await request("GET", "/v1/history/conversations?archived=true", tokenA);
  const archivedId = archivedList.json.conversations[0].id;
  await request("PATCH", `/v1/history/conversations/${archivedId}`, tokenA, { title: "改名后" });
  const stillArchived = await request("GET", "/v1/history/conversations?archived=true", tokenA);
  assert.equal(stillArchived.json.conversations.length, 1);
  ok("仅改标题不会取消归档");

  // 4) persist 用户消息按 clientMessageId 幂等
  const [userRowA] = await db.query("SELECT id FROM users WHERE email=$1", ["history-a@example.com"]);
  const userIdA = userRowA.id;
  const conversationIdForIdem = await chat.createConversation(userIdA, "幂等测试");
  const cid = "client-idempotent-1";
  const first = await chat.appendMessage(userIdA, conversationIdForIdem, { role: "user", content: "同一条", clientMessageId: cid });
  const second = await chat.appendMessage(userIdA, conversationIdForIdem, { role: "user", content: "同一条", clientMessageId: cid });
  assert.equal(first.id, second.id);
  const idemCount = await db.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE client_message_id=$1", [cid]);
  assert.equal(Number(idemCount[0].n), 1);
  ok("persist 用户消息重试不重复写入");

  // 5) 头像：上传 → 设置 → me 返回短时 avatarUrl
  const avatarUpload = await request("POST", "/v1/attachments/upload", tokenA, { kind: "avatar", mimeType: "image/png", data: png });
  assert.equal(avatarUpload.status, 200, JSON.stringify(avatarUpload.json));
  const avatarPatch = await request("PATCH", "/v1/auth/me", tokenA, { avatarAttachmentId: avatarUpload.json.id });
  assert.equal(avatarPatch.status, 200, JSON.stringify(avatarPatch.json));
  const me = await request("GET", "/v1/auth/me", tokenA);
  assert.ok(me.json.avatarUrl, "me 未返回 avatarUrl");
  const avatarContent = await fetch(base + me.json.avatarUrl);
  assert.equal(avatarContent.status, 200);
  const otherAvatar = await request("PATCH", "/v1/auth/me", tokenB, { avatarAttachmentId: avatarUpload.json.id });
  assert.equal(otherAvatar.status, 400);
  ok("头像可上传设置并短时读取，他人无法复用");

  console.log(`\n历史烟测通过：${checks} 组检查`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  await fs.rm(home, { recursive: true, force: true });
  if (originalJwt === undefined) delete process.env.AUTH_JWT_SECRET;
  else process.env.AUTH_JWT_SECRET = originalJwt;
}
