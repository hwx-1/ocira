import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";

// 绝不加载开发者本机环境、模型或数据库
const home = mkdtempSync(join(tmpdir(), "ocira-update-push-"));
process.env.CLOUD_RELAY_HOME = home;
process.env.DATABASE_URL = "";
process.env.AUTH_JWT_SECRET = randomBytes(32).toString("hex");
process.env.UPDATE_PUSH_TOKEN = "push-fixture-token";
process.env.UPDATE_HEARTBEAT_MS = "120";
process.env.ADMIN_API_KEY = "";

const { createDb } = await import("../src/db/index.ts");
const { UpdatePushService, formatUpdateFrame, updateStreamId } = await import("../src/updates/service.ts");
const { createHttpServer } = await import("../src/http/server.ts");
const { signAccessToken } = await import("../src/auth/tokens.ts");

const manifestUrl = "https://github.com/fixture/ocira/releases/latest/download/latest.json";

test("broadcasts only on change, is idempotent and survives a restart", async (t) => {
  const db = await createDb();
  const service = new UpdatePushService(db);
  assert.equal(await service.latest(), null);

  const received = [];
  const closed = [];
  const off = service.subscribe({ send: (release) => received.push(release), close: () => closed.push(true) });

  const first = await service.publish({
    version: "0.2.70", publishedAt: 1_000, notes: "修复更新提示", manifestUrl, signature: "minisign-fixture"
  });
  assert.equal(first.changed, true);
  assert.equal(first.delivered, 1);
  assert.deepEqual(received, [
    { version: "0.2.70", publishedAt: 1_000, notes: "修复更新提示", manifestUrl, signature: "minisign-fixture" }
  ]);
  assert.equal(updateStreamId(received[0]), "0.2.70:1000");
  assert.equal(
    formatUpdateFrame(received[0]),
    "id: 0.2.70:1000\nevent: update.available\ndata: " +
      JSON.stringify({ version: "0.2.70", publishedAt: 1_000, notes: "修复更新提示", manifestUrl, signature: "minisign-fixture" }) +
      "\n\n"
  );

  // 同一版本、同一元数据重复提交（发布流水线重跑）→ 不写库不广播
  const replay = await service.publish({
    version: "0.2.70", publishedAt: 1_000, notes: "修复更新提示", manifestUrl, signature: "minisign-fixture"
  });
  assert.equal(replay.changed, false);
  assert.equal(replay.delivered, 0);
  assert.equal(received.length, 1);

  // 元数据变化（同版本换发布时间/说明）→ 视为新事件并广播
  const changed = await service.publish({ version: "0.2.70", publishedAt: 2_000, notes: "补充说明" });
  assert.equal(changed.changed, true);
  assert.equal(received.length, 2);

  // 非法输入被拒绝，且不覆盖已发布内容
  await assert.rejects(service.publish({ version: "not-a-version", publishedAt: 3_000 }));
  await assert.rejects(service.publish({ version: "0.2.71", publishedAt: -1 }));
  assert.equal((await service.latest()).version, "0.2.70");

  off();
  assert.equal(service.subscriberCount, 0);

  // 进程重启（新实例）后最新元数据仍在库里
  const restarted = new UpdatePushService(db);
  assert.deepEqual(await restarted.latest(), { version: "0.2.70", publishedAt: 2_000, notes: "补充说明" });

  // 优雅退出：closeAll 关闭剩余连接并清空订阅
  restarted.subscribe({ send() {}, close: () => closed.push(true) });
  restarted.closeAll();
  assert.equal(restarted.subscriberCount, 0);
  assert.equal(closed.length, 1);
  await db.close();
});

test("SSE endpoint requires a user token, sends snapshot, broadcasts, heartbeats and reconnects", { timeout: 30000 }, async (t) => {
  const db = await createDb();
  const updates = new UpdatePushService(db);
  await updates.publish({ version: "0.2.72", publishedAt: 5_000 });
  const { server } = createHttpServer(null, null, null, null, null, null, null, null, { updates });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });

  // 未带登录凭证 → 401；未带发布令牌 → 401
  const unauth = await fetch(base + "/v1/updates/stream");
  assert.equal(unauth.status, 401);
  await unauth.body?.cancel();
  const noKey = await fetch(base + "/v1/updates/publish", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "0.2.73" })
  });
  assert.equal(noKey.status, 401);
  await noKey.body?.cancel();
  const wrongKey = await fetch(base + "/v1/updates/publish", {
    method: "POST", headers: { "Content-Type": "application/json", "x-admin-key": "wrong" },
    body: JSON.stringify({ version: "0.2.73" })
  });
  assert.equal(wrongKey.status, 401);
  await wrongKey.body?.cancel();

  const { token } = await signAccessToken("user_1", "dev@example.invalid");

  // 最新元数据查询
  const latest = await fetch(base + "/v1/updates/latest", { headers: { Authorization: "Bearer " + token } });
  assert.equal(latest.status, 200);
  assert.deepEqual((await latest.json()).update, { version: "0.2.72", publishedAt: 5_000 });

  const state = { text: "" };
  const controller = new AbortController();
  const stream = await fetch(base + "/v1/updates/stream", {
    headers: { Authorization: "Bearer " + token }, signal: controller.signal
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.equal(stream.headers.get("cache-control"), "no-cache, no-transform");
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  const readUntil = async (predicate, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(state.text)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("SSE 等待超时，已收到: " + JSON.stringify(state.text.slice(-500)));
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("SSE 读取超时")), remaining))
      ]);
      if (chunk.done) throw new Error("SSE 流提前结束，已收到: " + JSON.stringify(state.text.slice(-500)));
      state.text += decoder.decode(chunk.value, { stream: true });
    }
  };

  // 建连快照：立即收到当前最新版本与 retry 间隔
  await readUntil((text) => text.includes('"version":"0.2.72"'));
  assert.match(state.text, /^retry: 5000\n\n/);
  assert.match(state.text, /id: 0\.2\.72:5000\nevent: update\.available\ndata: \{/);

  // 发布新版本 → 广播给在线订阅者
  const published = await fetch(base + "/v1/updates/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-update-push-token": "push-fixture-token" },
    body: JSON.stringify({ version: "0.2.73", publishedAt: 6_000, notes: "新版本说明", manifestUrl })
  });
  assert.equal(published.status, 200);
  const result = await published.json();
  assert.equal(result.changed, true);
  assert.equal(result.delivered, 1);
  assert.deepEqual(result.update, { version: "0.2.73", publishedAt: 6_000, notes: "新版本说明", manifestUrl });
  await readUntil((text) => text.includes('"version":"0.2.73"'));
  const frame = /id: 0\.2\.73:6000\nevent: update\.available\ndata: (\{[^\n]+\})\n\n/.exec(state.text);
  assert.ok(frame, "应收到 0.2.73 的 update.available 帧");
  assert.deepEqual(JSON.parse(frame[1]), { version: "0.2.73", publishedAt: 6_000, notes: "新版本说明", manifestUrl });

  // 同一版本重发 → changed=false，不再广播
  const replay = await fetch(base + "/v1/updates/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-update-push-token": "push-fixture-token" },
    body: JSON.stringify({ version: "0.2.73", publishedAt: 6_000, notes: "新版本说明", manifestUrl })
  });
  assert.equal((await replay.json()).changed, false);

  // 心跳注释帧（测试把心跳周期压到 120ms）
  await readUntil((text) => /^: heartbeat \d+$/m.test(text));

  // 断线重连：旧连接断开后订阅者被清理，新连接收到最新快照
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(updates.subscriberCount, 0);
  const second = new AbortController();
  const again = await fetch(base + "/v1/updates/stream", {
    headers: { Authorization: "Bearer " + token }, signal: second.signal
  });
  assert.equal(again.status, 200);
  const reader2 = again.body.getReader();
  let reconnected = "";
  const deadline = Date.now() + 5_000;
  while (!reconnected.includes('"version":"0.2.73"')) {
    assert.ok(Date.now() < deadline, "重连后应收到最新快照");
    const chunk = await reader2.read();
    if (chunk.done) break;
    reconnected += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(reconnected, /id: 0\.2\.73:6000\nevent: update\.available\ndata: /);
  second.abort();
  await db.close();
});
