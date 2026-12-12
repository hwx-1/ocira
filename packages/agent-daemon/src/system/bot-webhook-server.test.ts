import { createHmac } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-webhook-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "webhook.db");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

let db: typeof import("../db/sqlite.js").daemonDb;
let runtime: InstanceType<typeof import("./bot-runtime.js").BotRuntime>;
let webhook: typeof import("./bot-webhook-server.js").botWebhookServer;
let base = "";
const token = "t".repeat(32);
const secret = "s".repeat(32);

function sign(timestamp: string, body: string) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

beforeAll(async () => {
  const port = await freePort();
  process.env.BOT_WEBHOOK_PORT = String(port);
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  const { BotRuntime } = await import("./bot-runtime.js");
  ({ botWebhookServer: webhook } = await import("./bot-webhook-server.js"));
  db.createBot({
    id: "bot_hook_http", name: "Hook", avatar: "🤖", expertId: "expert", persona: "",
    preferredModelId: null, directory: path.join(home, "bots", "hook"), projectPath: home
  });
  db.createBotAutomation({
    id: "auto_hook_http", botId: "bot_hook_http", name: "HTTP", prompt: "处理事件", enabled: true,
    triggerType: "webhook", projectPath: home, isolation: "worktree", schedule: null,
    timezone: "UTC", nextRunAt: null, webhookToken: token, webhookSigningKey: secret,
    webhookFilter: {}, requireSignature: true
  });
  runtime = new BotRuntime({
    dispatch: () => ({ workerId: "worker_hook", taskId: "task_hook", status: "accepted" }),
    cancelTask: () => undefined,
    emit: () => undefined
  });
  await webhook.start(runtime);
  base = `http://127.0.0.1:${port}/v1/bots/webhooks/${token}`;
});

afterAll(async () => {
  await webhook.stop();
  runtime.stop();
  db.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

async function post(body: string, opts: { timestamp?: string; signature?: string; delivery?: string } = {}) {
  const timestamp = opts.timestamp ?? String(Date.now());
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-myagent-timestamp": timestamp,
    "x-myagent-signature": opts.signature ?? sign(timestamp, body)
  };
  if (opts.delivery) headers["x-myagent-delivery-id"] = opts.delivery;
  const response = await fetch(base, { method: "POST", headers, body });
  return { status: response.status, json: await response.json() as { runId?: string; status: string; duplicate?: boolean; error?: string } };
}

describe("通用 Webhook HTTP", () => {
  it("有效签名创建运行，相同 delivery 幂等返回同一 run", async () => {
    const body = JSON.stringify({ action: "opened", text: "hello" });
    const first = await post(body, { delivery: "delivery-http-1" });
    expect(first.status).toBe(202);
    expect(first.json.runId).toBeTruthy();
    expect(db.getBotRun(first.json.runId!)?.task_id).toBe("task_hook");

    const second = await post(body, { delivery: "delivery-http-1" });
    expect(second.status).toBe(200);
    expect(second.json.duplicate).toBe(true);
    expect(second.json.runId).toBe(first.json.runId);
  });

  it("更换 delivery ID 的相同签名请求仍被请求指纹去重", async () => {
    const body = JSON.stringify({ action: "opened", text: "same-signature" });
    const timestamp = String(Date.now());
    const signature = sign(timestamp, body);
    const first = await post(body, { timestamp, signature, delivery: "replay-a" });
    const second = await post(body, { timestamp, signature, delivery: "replay-b" });
    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.json.duplicate).toBe(true);
    expect(second.json.runId).toBe(first.json.runId);
  });

  it("无 ID 且未签名的相同 body 视为不同事件，不误去重", async () => {
    db.updateBotAutomation("auto_hook_http", { requireSignature: false });
    const body = JSON.stringify({ action: "opened", text: "legit-distinct-event" });
    const first = await post(body, { timestamp: "", signature: "", delivery: undefined });
    const second = await post(body, { timestamp: "", signature: "", delivery: undefined });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(first.json.runId).not.toBe(second.json.runId);
    db.updateBotAutomation("auto_hook_http", { requireSignature: true });
  });

  it("拒绝错误签名和过期时间戳", async () => {
    const body = '{"x":1}';
    const bad = await post(body, { signature: "sha256=" + "0".repeat(64), delivery: "bad-sign" });
    expect(bad.status).toBe(401);
    const oldTs = String(Date.now() - 10 * 60_000);
    const stale = await post(body, { timestamp: oldTs, delivery: "stale" });
    expect(stale.status).toBe(401);
  });

  it("过滤不匹配返回 202 ignored 且不建运行", async () => {
    db.updateBotAutomation("auto_hook_http", { webhookFilter: { events: ["issues"], rules: [{ path: "action", op: "equals", value: "opened" }] } });
    const body = JSON.stringify({ action: "closed" });
    const result = await post(body, { delivery: "filtered-1" });
    expect(result.status).toBe(202);
    expect(result.json.status).toBe("ignored");
    expect(db.listBotRuns({ automationId: "auto_hook_http", limit: 50 }).runs.some((r) => r.delivery_id === "filtered-1")).toBe(false);
    db.updateBotAutomation("auto_hook_http", { webhookFilter: {} });
  });

  it("停用后旧 URL 返回 401，超大请求返回 413", async () => {
    const large = JSON.stringify({ data: "x".repeat(256 * 1024) });
    const tooLarge = await post(large, { delivery: "large-1" });
    expect(tooLarge.status).toBe(413);

    db.updateBotAutomation("auto_hook_http", { enabled: false });
    const disabled = await post('{"ok":true}', { delivery: "disabled-1" });
    expect(disabled.status).toBe(401);
  });
});
