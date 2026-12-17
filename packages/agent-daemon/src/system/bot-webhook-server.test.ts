import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotDispatchRequest } from "./bot-runtime.js";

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
let runView: typeof import("./bot-runtime.js").runView;
const dispatched: BotDispatchRequest[] = [];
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
  ({ runView } = await import("./bot-runtime.js"));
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
    dispatch: request => {
      dispatched.push(request);
      return { workerId: "worker_hook", taskId: request.gitHubCheck ? request.runId : "task_hook", status: "accepted" };
    },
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
  it("创建运行失败不会吞掉通用 Webhook，恢复后原事件可重投", async () => {
    const body = JSON.stringify({ message: "transactional-delivery" });
    const options = { delivery: "db-fault", timestamp: String(Date.now()) };
    const row = () => db.db.prepare("SELECT run_id FROM bot_webhook_deliveries WHERE delivery_id='db-fault'").get();
    db.db.exec(`CREATE TEMP TRIGGER fail_hook_run BEFORE INSERT ON bot_runs WHEN new.delivery_id='db-fault'
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    const first = await post(body, options).finally(() => db.db.exec("DROP TRIGGER fail_hook_run"));
    const reserved = row();
    const retry = await post(body, options);
    if (retry.json.runId) db.updateBotRun(retry.json.runId, { status: "completed" });
    expect({ first: first.status, reserved, retry: retry.status }).toEqual({ first: 503, reserved: undefined, retry: 202 });
    expect(retry.json.runId).toBeTruthy();
    expect(row()).toEqual({ run_id: retry.json.runId });
    expect((await post(body, { ...options, delivery: "retry-another-id" })).json.runId).toBe(retry.json.runId);
  });

  it("暂时读不到投递回执时返回可重试的 503，不向调用方暴露数据库信息", async () => {
    const body = JSON.stringify({ message: "receipt-unavailable" });
    const options = { delivery: "db-read-fault", timestamp: String(Date.now()) };
    // Shadow the receipts table only on this connection, leaving the stored data intact.
    db.db.exec("CREATE TEMP VIEW bot_webhook_deliveries AS SELECT * FROM missing_receipt_storage");
    const first = await post(body, options).finally(() => db.db.exec("DROP VIEW temp.bot_webhook_deliveries"));
    expect(db.getBotRunByDelivery("auto_hook_http", options.delivery)).toBeUndefined();
    const retry = await post(body, options);
    if (retry.json.runId) db.updateBotRun(retry.json.runId, { status: "completed" });
    expect(first.status).toBe(503);
    expect(first.json.error).toBe("Webhook 请求无法处理");
    expect(retry.status).toBe(202);
    expect(retry.json.runId).toBeTruthy();
  });

  it("首次查询后出现同指纹回执时，回滚多余运行并返回原运行号", async () => {
    const body = JSON.stringify({ message: "late-receipt" });
    const timestamp = String(Date.now());
    const first = await post(body, { timestamp, delivery: "late-first" });
    if (first.json.runId) db.updateBotRun(first.json.runId, { status: "completed" });
    expect(first.json.runId).toBeTruthy();
    const before = dispatched.length;
    const preflight = vi.spyOn(db, "getBotWebhookReceipt").mockReturnValueOnce(undefined);
    const replay = await post(body, { timestamp, delivery: "late-retry" }).finally(() => preflight.mockRestore());
    expect(replay.status).toBe(200);
    expect(replay.json).toMatchObject({ runId: first.json.runId, duplicate: true });
    expect(db.getBotRunByDelivery("auto_hook_http", "late-retry")).toBeUndefined();
    expect(dispatched).toHaveLength(before);
  });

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

  it("不同签名时间的原文可重投，内容改变不能借已登记或别名编号复用回执", async () => {
    const delivery = "bound-content";
    const timestamp = String(Date.now() - 2000);
    const body = JSON.stringify({ text: "test request A" });
    const first = await post(body, { delivery, timestamp });
    expect(first.status).toBe(202);
    const count = dispatched.length;
    const again = await post(body, { delivery });
    expect(again.json).toMatchObject({ duplicate: true, runId: first.json.runId });
    const alias = await post(body, { delivery: "alias-id", timestamp });
    expect(alias.json.runId).toBe(first.json.runId);
    for (const id of [delivery, "alias-id"]) {
      const result = await post('{"text":"test request B"}', { delivery: id });
      expect(result.status).toBe(409);
      expect(result.json.runId).toBeNull();
    }
    expect(dispatched).toHaveLength(count);
    db.updateBotRun(first.json.runId!, { status: "completed" });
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

describe("GitHub PR 检查事件", () => {
  const project = path.join(home, "project");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  let sha: string;
  const config = { repository: "test/project", pullNumber: 17, ignoreActor: "our-bot[bot]" };
  const check = { id: 2001, status: "completed", conclusion: "failure", name: "unit", head_sha: "",
    pull_requests: [{ number: 17, head: { sha: "" } }], output: { text: "UNTRUSTED_LOG_DO_NOT_FORWARD" } };
  const event = { action: "completed", repository: { full_name: "Test/Project" }, sender: { login: "source" }, check_run: check };
  const repo = { full_name: "test/project" };
  const pull = { number: 17, state: "open", base: { repo }, head: { sha: "", repo } };
  beforeAll(() => {
    fs.mkdirSync(project);
    git("init", "-q", "-b", "fixtures");
    git("-c", "user.name=Tests", "-c", "user.email=qa@invalid", "commit", "-qm", "fixture", "--allow-empty");
    git("remote", "add", "origin", "https://github.com/test/project.git");
    sha = git("rev-parse", "HEAD");
    pull.head.sha = check.head_sha = check.pull_requests[0].head.sha = sha;
  });
  const api = vi.fn();
  const nativeFetch = globalThis.fetch;
  let count = 0;
  let target = "";
  let url = "";
  beforeEach(() => {
    const key = "native" + String(++count).padStart(28, "0");
    target = "auto_" + key;
    url = base.replace(token, key);
    db.createBotAutomation({
      id: target, botId: "bot_hook_http", name: "原生检查", prompt: "确认失败原因", enabled: true,
      triggerType: "webhook", projectPath: project, isolation: "worktree", schedule: null,
      timezone: "UTC", nextRunAt: null, webhookToken: key, webhookSigningKey: secret,
      webhookFilter: { gitHubCheck: config }, requireSignature: true
    });
    api.mockReset().mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const address = new URL(input);
      expect(address.origin).toBe("https://api.github.com");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      if (address.pathname === "/repos/test/project/pulls/17") return Response.json(pull);
      expect(address.pathname).toBe("/repos/test/project/commits/" + sha + "/check-runs");
      expect(address.searchParams.get("filter")).toBe("latest");
      expect(address.searchParams.get("check_name")).toBe(check.name);
      return Response.json({ total_count: 1, check_runs: [check] });
    });
    vi.stubGlobal("fetch", api);
    dispatched.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  async function deliver(body: unknown = event, id = "delivery-1", signature?: string, eventName = "check_run") {
    const raw = JSON.stringify(body);
    const digest = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
    const response = await nativeFetch(url, { method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-github-event": eventName, "x-github-delivery": id,
      "x-hub-signature-256": signature ?? digest
    } });
    return { httpStatus: response.status, ...await response.json() as { runId?: string; duplicate?: boolean } };
  }

  it("写入投递回执失败时恢复到未接收状态，派发前回执已有运行号", async () => {
    db.db.exec(`CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON bot_webhook_deliveries
      BEGIN SELECT RAISE(ABORT, 'simulated delivery write failure'); END`);
    const failed = await deliver().finally(() => db.db.exec("DROP TRIGGER fail_delivery"));
    expect(failed.httpStatus).toBe(503);
    expect(dispatched).toHaveLength(0);
    expect(db.listBotRuns({ automationId: target, limit: 10 }).total).toBe(0);
    expect(db.db.prepare("SELECT run_id FROM github_check_sources WHERE automation_id=?").get(target)).toBeUndefined();
    db.db.exec(`CREATE TEMP TRIGGER require_run_id BEFORE INSERT ON bot_webhook_deliveries
      WHEN new.run_id IS NULL OR NOT EXISTS (SELECT 1 FROM bot_runs WHERE id=new.run_id)
      BEGIN SELECT RAISE(ABORT, 'receipt requires an existing run'); END`);
    const retry = await deliver().finally(() => db.db.exec("DROP TRIGGER require_run_id"));
    expect(retry.httpStatus).toBe(202);
    expect(dispatched).toHaveLength(1);
  });

  it("运行历史清理后仍返回原编号，不能重复触发已经执行的检查", async () => {
    const original = await deliver();
    db.updateBotRun(original.runId!, { status: "failed" });
    db.pruneBotRuns(target, 0);
    expect(db.getBotRun(original.runId!)).toBeUndefined();
    expect(await deliver(event, "another-id")).toMatchObject({
      httpStatus: 200, duplicate: true, runId: original.runId
    });
    expect(dispatched).toHaveLength(1);
  });

  it("GitHub 来源写入失败回滚整次接收，重投只派发一次", async () => {
    db.db.exec(`CREATE TEMP TRIGGER fail_check_source BEFORE INSERT ON github_check_sources
      BEGIN SELECT RAISE(ABORT, 'simulated source write failure'); END`);
    const first = await deliver().finally(() => db.db.exec("DROP TRIGGER fail_check_source"));
    const reserved = db.db.prepare("SELECT run_id FROM bot_webhook_deliveries WHERE automation_id=?").get(target);
    const count = db.listBotRuns({ automationId: target, limit: 10 }).total;
    const retry = await deliver();
    expect({ first: first.httpStatus, reserved, count, retry: retry.httpStatus }).toEqual({
      first: 503, reserved: undefined, count: 0, retry: 202
    });
    expect(retry.runId).toBeTruthy();
    const replay = await deliver(event, "other-id");
    expect(replay).toMatchObject({ duplicate: true, runId: retry.runId });
    expect(dispatched).toHaveLength(1);
  });

  it("旧版未回填运行号的投递按原编号核对，不确定的结果交给人工", async () => {
    const run = await deliver();
    db.db.prepare("UPDATE bot_webhook_deliveries SET run_id=NULL WHERE automation_id=?").run(target);
    const replay = await deliver(event, "new-identifier");
    expect(replay).toMatchObject({ duplicate: true, runId: run.runId });
    db.db.prepare("DELETE FROM bot_runs WHERE id=?").run(run.runId);
    expect((await deliver()).httpStatus).toBe(409);
    expect(dispatched).toHaveLength(1);
  });

  it("验签并核对当前 PR 和最新失败，同一提交只派发一次，事件正文不进入指令", async () => {
    const first = await deliver();
    expect(first.runId).toBeTruthy();
    expect(api).toHaveBeenCalledTimes(2);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ requireApproval: true, hasUntrustedEvent: true, gitHubCheck: {
      repository: "test/project", pullNumber: 17, headSha: sha, checkId: 2001, checkName: "unit",
      pullUrl: "https://github.com/test/project/pull/17"
    } });
    expect(dispatched[0].effectivePrompt).not.toContain("UNTRUSTED_LOG_DO_NOT_FORWARD");
    expect(dispatched[0].effectivePrompt).toContain(sha);
    const run = db.getBotRun(first.runId!)!;
    expect(run.prompt).not.toContain(sha);
    expect(runView(run).gitHubCheck?.headSha).toBe(sha);
    expect((await deliver()).runId).toBe(first.runId);
    expect((await deliver({ ...event, check_run: { ...check, id: 3000 } }, "new-id")).runId).toBe(first.runId);
    expect(dispatched).toHaveLength(1);
    expect(api).toHaveBeenCalledTimes(2);
    expect(() => runtime.trigger({ automationId: target, source: "manual" })).toThrow();
    db.updateBotRun(run.id, { status: "failed" });
    expect(() => runtime.retry(run.id)).toThrow();
  });

  it("原生投递号绑定已签名内容，PR 相同也不能掩盖冲突", async () => {
    const first = await deliver();
    expect(first.httpStatus).toBe(202);
    const changed = await deliver({ ...event, check_run: { ...check, id: 3030 } });
    expect(changed).toMatchObject({ httpStatus: 409, runId: null });
    expect(dispatched).toHaveLength(1);
  });

  it("签名模式互不替代，不能通过取消签名要求绕开", async () => {
    const rejected = await deliver(event, "1", sign(String(Date.now()), JSON.stringify(event)));
    expect(rejected.runId).toBeFalsy();
    db.updateBotAutomation(target, { requireSignature: false });
    expect((await deliver()).runId).toBeFalsy();
    expect(dispatched).toHaveLength(0);
    expect(api).not.toHaveBeenCalled();
  });

  it("过滤成功、无关联、旧头、自身活动、其他仓库和错误事件类型", async () => {
    const other = "b".repeat(40);
    const bodies = [{ ...event, action: "created" }, { ...event, sender: { login: "OUR-BOT[bot]" } },
      { ...event, repository: { full_name: "elsewhere/repo" } }, { ...event, check_run: { ...check, conclusion: "success" } },
      { ...event, check_run: { ...check, pull_requests: [] } },
      { ...event, check_run: { ...check, pull_requests: [{ number: 17, head: { sha: other } }] } },
      { ...event, check_run: { ...check, pull_requests: [{ number: 18, head: { sha } }] } }];
    for (const [i, body] of bodies.entries()) expect((await deliver(body, String(i))).runId).toBeFalsy();
    expect((await deliver(event, "other", undefined, "pull_request")).runId).toBeFalsy();
    expect(api).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
  });

  it("重跑已成功、PR 已更新或只读核对失败时禁止派发，允许稍后重投", async () => {
    const good = api.getMockImplementation()!;
    api.mockImplementation(async (input: string | URL, init: RequestInit) => String(input).includes("/pulls/")
      ? Response.json({ ...pull, head: { repo, sha: "b".repeat(40) } }) : good(input, init));
    expect((await deliver()).runId).toBeFalsy();
    api.mockImplementation(async (input: string | URL, init: RequestInit) => String(input).includes("/check-runs")
      ? Response.json({ total_count: 1, check_runs: [{ ...check, id: 2500, conclusion: "success" }] }) : good(input, init));
    expect((await deliver()).runId).toBeFalsy();
    api.mockImplementation(async () => new Response("", { status: 503 }));
    expect((await deliver()).runId).toBeFalsy();
    expect(dispatched).toHaveLength(0);
    api.mockImplementation(good);
    expect((await deliver()).runId).toBeTruthy();
    expect(dispatched).toHaveLength(1);
  });

  it("本地仓库不匹配或前一任务仍在处理时，不消耗投递编号，恢复后允许重投", async () => {
    git("remote", "set-url", "origin", "https://github.com/test/other.git");
    try { expect((await deliver()).httpStatus).toBe(409); }
    finally { git("remote", "set-url", "origin", "https://github.com/test/project.git"); }
    const active = db.createBotRun({ id: "busy", automationId: target, botId: "bot_hook_http", triggerType: "manual",
      projectPath: project, prompt: "previous", status: "running" });
    expect((await deliver()).httpStatus).toBe(409);
    db.updateBotRun(active.run.id, { status: "completed" });
    expect((await deliver()).runId).toBeTruthy();
    expect(dispatched).toHaveLength(1);
  });

  it("等待版本核对期间已被另一请求判定过期，旧的成功响应不能恢复执行", async () => {
    const { linkCheckTask, validateCheckTask } = await import("./github-check.js");
    const { runId } = await deliver();
    db.createTask({ id: runId!, botId: "bot_hook_http", prompt: "验证", workspacePath: project,
      requirePlanApproval: true, untrustedEvent: true, isolation: "worktree" });
    linkCheckTask(runId!, runId!);
    const good = api.getMockImplementation()!;
    api.mockImplementationOnce((input: string | URL, init: RequestInit) => {
      db.db.prepare("UPDATE github_check_sources SET superseded=1 WHERE run_id=?").run(runId);
      return good(input, init);
    });
    await expect(validateCheckTask(runId!)).rejects.toThrow(/已变化，原任务不能继续交付/);
  });

  it("两个并发投递和一次异步核对期间停用都安全", async () => {
    const good = api.getMockImplementation()!;
    api.mockImplementation(async (input: string | URL, init: RequestInit) => {
      db.updateBotAutomation(target, { enabled: false });
      return good(input, init);
    });
    expect((await deliver()).runId).toBeFalsy();
    db.updateBotAutomation(target, { enabled: true });
    api.mockImplementation(good);
    const [a, b] = await Promise.all([deliver(event, "one"), deliver(event, "two")]);
    expect(a.runId).toBeTruthy();
    expect(b.runId).toBe(a.runId);
    expect(dispatched).toHaveLength(1);
  });
});
