import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import type { BotRun, BotWebhookSecret, TaskEventsResult } from "@myagent/protocol-sdk";
import { freePort, startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

async function modelFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-switch-model-"));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "project");
  const file = path.join(home, "checkpoint.db");
  fs.mkdirSync(home);
  const requests: { model: string; messages: unknown[] }[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    if (!body.stream) {
      const plan = { goalSummary: "核对交接", nodes: [{ id: "step_1", title: "核对交接",
        instruction: "核对已有的公开约定并简要报告", expertId: "general-assistant", dependsOn: [], isVerificationStep: false }] };
      const name = body.tools?.[0]?.function?.name;
      const message = name ? { role: "assistant", content: null,
        tool_calls: [{ id: "planCall", type: "function", function: { name, arguments: JSON.stringify(plan) } }] }
        : { role: "assistant", content: JSON.stringify(plan) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "plan", object: "chat.completion", created: 1, model: "fixture",
        choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null = null) => {
      res.write("data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    };
    emit({ role: "assistant" });
    emit({ content: "已整理接口约定，下一步核对响应格式。" });
    emit({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("no fixture port");

  const start = (env: Record<string, string> = {}) => startIsolatedDaemon({ workspace, env: {
    MYAGENT_HOME: home, DAEMON_DB_PATH: file, EXPERTS_DIR: path.join(home, "experts"), BOT_WEBHOOK_ENABLED: "0", ...env
  } });
  const dispose = () => {
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { workspace, requests, file, address, start, dispose };
}

it("resumes from host evidence on another model after a process restart and event retention", async () => {
  const { workspace, requests, file, address, start, dispose } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  const finish = async (taskId: string, round: number) => {
    const read = () => daemon!.rpc<TaskEventsResult>("task.events", { taskId, sinceSeq: 0 });
    await expect.poll(async () => {
      const { checkpoint } = await read();
      return checkpoint?.round === round ? checkpoint.status : undefined;
    }, { timeout: 25_000, interval: 200 }).toBe("completed");
    return read();
  };
  try {
    daemon = await start();
    const choices = new Map<string, string>();
    for (const model of ["fixture-a", "fixture-b"]) {
      await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768, capabilities: ["tool_use", "coding"] });
      const { taskModels } = await daemon.rpc<{ taskModels: Array<{ logicalModelId: string; id: string; available: boolean }> }>("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, actualModelName: model, apiKey: "fixture" });
      choices.set(model, taskModels.find(m => m.logicalModelId === model && m.available)!.id);
    }
    const [expert] = await daemon.rpc<Array<{ id: string }>>("experts.list");
    const { taskId } = await daemon.rpc<{ taskId: string }>("task.start", {
      workspace, isolation: "local", expertId: expert.id, prompt: "列出接口约定的重点。",
      modelChoice: { mode: "manual", modelId: choices.get("fixture-a") }
    });
    const first = await finish(taskId, 1);
    expect(first.checkpoint).toMatchObject({ total: 1, completed: 1, delivery: "workspace" });
    expect(first.events.at(-1)?.event.type).toBe("task.finished");
    await daemon.stop();
    daemon = undefined;
    // Force retention of no old streaming text. Keep the receipt, just as production pruning does.
    const db = new Database(file);
    try {
      const last = first.events.at(-1)!.seq;
      db.prepare("DELETE FROM task_events WHERE task_id=? AND seq<?").run(taskId, last);
      db.prepare("INSERT OR REPLACE INTO task_event_watermarks(task_id,pruned_to) VALUES (?,?)").run(taskId, last - 1);
    } finally { db.close(); }
    daemon = await start();
    const previous = await daemon.rpc<TaskEventsResult>("task.events", { taskId, tail: true });
    expect(previous.checkpoint).toEqual(first.checkpoint);
    await daemon.rpc("task.followUp", { taskId, expertId: expert.id, prompt: "接着核对响应格式。", modelChoice: { mode: "manual", modelId: choices.get("fixture-b") } });
    const second = await finish(taskId, 2);
    expect(second.checkpoint?.attemptId).not.toBe(first.checkpoint?.attemptId);
    expect(second.historyPruned).toBe(true);
    const prompt = JSON.stringify(requests.find(r => r.model === "fixture-b")?.messages);
    expect(prompt).toContain("【引擎检查点】");
    expect(prompt).toContain("已完成节点 1/1");
    expect(prompt).toContain("接着核对响应格式");
    expect(requests.filter(r => r.model === "fixture-a")).toHaveLength(1);
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);

async function createFixtureBot(daemon: IsolatedDaemon, workspace: string, port: number, approvalMode = "policy") {
  const model = "fixture-a";
  await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768, capabilities: ["tool_use", "coding"] });
  await daemon.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
    baseUrl: `http://127.0.0.1:${port}/v1`, actualModelName: model, apiKey: "fixture" });
  const [expert] = await daemon.rpc<Array<{ id: string }>>("experts.list");
  return daemon.rpc<{ id: string }>("bot.create", { name: "接口维护", projectPath: workspace,
    expertId: expert.id, approvalMode, preferredModelId: model });
}

it("persists a returned Bot result through restart and accepts only the reviewed follow-up", async () => {
  const { workspace, requests, start, address, dispose } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  try {
    daemon = await start();
    const bot = await createFixtureBot(daemon, workspace, address.port);
    const { automation } = await daemon.rpc<{ automation: { id: string } }>("bot.automation.create", {
      botId: bot.id, name: "核对约定", prompt: "列出接口约定的重点。", triggerType: "manual", projectPath: workspace, isolation: "local"
    });
    const { run } = await daemon.rpc<{ run: BotRun }>("bot.automation.runNow", { automationId: automation.id });
    expect(run.error).toBeNull();
    const read = () => daemon!.rpc<BotRun>("bot.run.get", { runId: run.id });
    const waitForReview = async (round: number) => {
      await expect.poll(async () => {
        const r = await read();
        return r.checkpoint?.round === round ? r.review?.state || r.error || r.status : "waiting";
      }, { timeout: 25_000, interval: 200 }).toBe("pending");
      return read();
    };
    const first = await waitForReview(1);
    const claim = () => daemon!.rpc<{ token?: string; kind?: string }>("bot.reminder.claim");
    const reminder = await claim();
    expect(reminder).toMatchObject({ token: expect.any(String), kind: "review" });
    expect(await claim()).toEqual({ retryAfterMs: null });
    const confirm = () => daemon!.rpc("bot.reminder.confirm", { token: reminder.token, focused: false });
    expect(await confirm()).toBe(true);
    expect(await confirm()).toBe(false);
    // Simulate an OS submission with no ACK: restart must not repeat the alert.
    await daemon.stop();
    daemon = await start();
    expect(await claim()).toEqual({ retryAfterMs: null });
    expect(await read()).toMatchObject({ reminderIssue: "unknown", review: { state: "pending" } });
    expect(first.result).toContain("已整理接口约定");
    const decide = (attemptId: string, decision: string) =>
      daemon!.rpc<BotRun>("bot.run.review", { runId: run.id, attemptId, decision });
    await decide(first.review!.attemptId, "returned");
    await daemon.stop();
    daemon = undefined;
    daemon = await start();
    const { runs } = await daemon.rpc<{ runs: BotRun[] }>("bot.run.list", { botId: bot.id });
    expect(runs[0].review?.state).toBe("returned");
    expect(requests).toHaveLength(1);
    const followUp = () => daemon!.rpc<{ workerId: string }>("task.followUp", {
      taskId: run.taskId, prompt: "补充接口响应格式。", requestId: "revision-1"
    });
    await daemon.rpc("bot.update", { botId: bot.id, enabled: false });
    await expect(followUp()).rejects.toThrow(/停用/);
    await daemon.rpc("bot.update", { botId: bot.id, enabled: true });
    const forwarded = await followUp();
    expect(forwarded.workerId).not.toBe(run.workerId);
    const next = await waitForReview(2);
    expect(next.reminderIssue).toBeUndefined();
    const followUpReminder = await claim();
    expect(followUpReminder.kind).toBe("review");
    expect(followUpReminder.token).not.toBe(reminder.token);
    expect(next.workerId).toBe(forwarded.workerId);
    expect(next.review?.attemptId).not.toBe(first.review!.attemptId);
    await expect(decide(first.review!.attemptId, "accepted")).rejects.toThrow();
    const accepted = await decide(next.review!.attemptId, "accepted");
    expect(accepted.review?.state).toBe("accepted");
    expect(await daemon.rpc("bot.reminder.confirm", { token: followUpReminder.token, focused: false })).toBe(false);
    expect(await decide(next.review!.attemptId, "accepted")).toEqual(accepted);
    expect(requests).toHaveLength(2);
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);

it("claims one returned attempt across simultaneous follow-ups, conflicts and a lost reply after restart", async () => {
  const { workspace, requests, start, address, dispose, file } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  try {
    daemon = await start();
    const bot = await createFixtureBot(daemon, workspace, address.port);
    const { automation } = await daemon.rpc<{ automation: { id: string } }>("bot.automation.create", {
      botId: bot.id, name: "验收重试", prompt: "列出接口约定的重点。", triggerType: "manual", projectPath: workspace, isolation: "local"
    });
    const { run } = await daemon.rpc<{ run: BotRun }>("bot.automation.runNow", { automationId: automation.id });
    const read = () => daemon!.rpc<BotRun>("bot.run.get", { runId: run.id });
    const pending = async (round: number) => {
      await expect.poll(async () => {
        const row = await read();
        return row.checkpoint?.round === round && row.review?.state;
      }, { timeout: 25_000, interval: 200 }).toBe("pending");
      return (await read()).review!.attemptId;
    };
    const first = await pending(1);
    const send = (extra = {}) => daemon!.rpc<{ workerId: string; instructionId: number; duplicated: boolean }>("task.followUp", {
      taskId: run.taskId, prompt: "请补充边界用例。", returnAttemptId: first, ...extra
    });
    await daemon.rpc("bot.run.review", { runId: run.id, attemptId: first, decision: "returned" });
    const replies = await Promise.all([send(), send()]);
    expect(replies.map(x => x.duplicated).sort()).toEqual([false, true]);
    expect(replies[0].instructionId).toBe(replies[1].instructionId);
    expect(replies[0].workerId).toBe(replies[1].workerId);
    await expect(send({ prompt: "另一台电脑的新要求" })).rejects.toThrow(/不一致/);
    await expect(send({ modelChoice: { mode: "auto" } })).rejects.toThrow(/不一致/);
    const second = await pending(2);
    expect(second).not.toBe(first);
    await daemon.stop();
    daemon = undefined;
    daemon = await start();
    expect(await send()).toMatchObject({ duplicated: true, instructionId: replies[0].instructionId });
    await expect(send({ returnAttemptId: second })).rejects.toThrow(/退回/);
    await daemon.rpc("bot.run.review", { runId: run.id, attemptId: second, decision: "returned" });
    const desktop = await daemon.rpc<{ id: string; returnAttemptId?: string }[]>("task.list", { includeBotReview: true });
    expect(desktop.find(row => row.id === run.taskId)?.returnAttemptId).toBe(second);
    await expect(send({ returnAttemptId: "other-attempt" })).rejects.toThrow(/退回/);
    await expect(send({ returnAttemptId: "" })).rejects.toThrow();
    const next = await send({ returnAttemptId: second });
    expect(next.duplicated).toBe(false);
    await pending(3);
    await expect(send()).rejects.toThrow(/退回/);
    expect(requests).toHaveLength(3);
    const db = new Database(file, { readonly: true });
    try {
      expect(db.prepare("SELECT count(*) FROM worker_instructions WHERE return_attempt_id IS NOT NULL").pluck().get()).toBe(2);
    } finally { db.close(); }
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);

it("accepts a failed webhook registration once across restarts without bypassing approval", async () => {
  const { workspace, requests, start, address, dispose, file } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  try {
    const port = await freePort();
    const env = { BOT_WEBHOOK_ENABLED: "1", BOT_WEBHOOK_PORT: String(port) };
    daemon = await start(env);
    const bot = await createFixtureBot(daemon, workspace, address.port, "manual");
    const { automation, signingKey, webhookUrl } = await daemon.rpc<BotWebhookSecret>("bot.automation.create", {
      botId: bot.id, name: "检查事件", prompt: "核对接口文档。", triggerType: "webhook",
      projectPath: workspace, isolation: "local", requireSignature: true
    });
    expect(new URL(webhookUrl).origin).toBe("http://127.0.0.1:" + port);
    const body = JSON.stringify({ action: "opened" });
    const timestamp = String(Date.now());
    const signature = "sha256=" + createHmac("sha256", signingKey).update(timestamp + "." + body).digest("hex");
    const send = async (id: string) => {
      const res = await fetch(webhookUrl, { method: "POST", body, headers: {
        "content-type": "application/json", "x-myagent-timestamp": timestamp,
        "x-myagent-delivery-id": id, "x-myagent-signature": signature
      } });
      return { http: res.status, ...await res.json() as { runId: string | null; duplicate?: boolean } };
    };

    const db = new Database(file);
    try {
      db.exec(`CREATE TRIGGER fail_run BEFORE INSERT ON bot_runs
        BEGIN SELECT RAISE(ABORT, 'temporary fixture failure'); END`);
      const failure = await send("stable-id");
      db.exec("DROP TRIGGER fail_run");
      expect(failure).toMatchObject({ http: 503, runId: null });
      expect(db.prepare("SELECT count(*) FROM bot_webhook_deliveries").pluck().get()).toBe(0);
    } finally { db.close(); }

    await daemon.stop();
    daemon = await start(env);
    const accepted = await send("stable-id");
    expect(accepted.http).toBe(202);
    expect(accepted.runId).toBeTruthy();
    await expect.poll(async () =>
      (await daemon!.rpc<BotRun>("bot.run.get", { runId: accepted.runId })).status,
      { timeout: 20_000, interval: 200 }).toBe("waiting_approval");

    await daemon.stop();
    daemon = await start(env);
    expect(await send("renamed-id")).toMatchObject({ http: 200, runId: accepted.runId, duplicate: true });
    const list = await daemon.rpc<{ total: number }>("bot.run.list", { automationId: automation.id });
    expect(list.total).toBe(1);
    expect(requests).toHaveLength(0);
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);

it.each([false, true])("checks the PR again after approval, protecting newer commits (moved=%s)", async moved => {
  const { workspace, requests, start, address, dispose, file } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  try {
    fs.mkdirSync(workspace);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "pipe", encoding: "utf8" }).trim();
    git("init", "-q", "-b", "fixture");
    git("config", "user.name", "Ocira fixtures");
    git("config", "user.email", "qa@invalid");
    git("commit", "-qm", "base", "--allow-empty");
    git("remote", "add", "origin", "https://github.com/acme/fixture.git");
    const sha = git("rev-parse", "HEAD");
    const repo = { full_name: "acme/fixture" };
    const check = { id: 77, name: "unit", head_sha: sha, status: "completed", conclusion: "failure",
      pull_requests: [{ number: 5, head: { sha } }] };
    const movedFile = file + ".moved";
    const fixture = file + ".mjs";
    // Keep API and model traffic isolated. Only the real webhook endpoint and local model are contacted.
    fs.writeFileSync(fixture, `
      import { existsSync } from "node:fs";
      const native = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input.url || input);
        if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return native(input, init);
        if (url.origin !== "https://api.github.com") throw new Error("offline test");
        if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [${JSON.stringify(check)}] });
        const repo = ${JSON.stringify(repo)};
        const sha = existsSync(${JSON.stringify(movedFile)}) ? "f".repeat(40) : "${sha}";
        return Response.json({ state: "open", number: 5, base: { repo }, head: { sha, repo } });
      };
    `);
    const webhookPort = await freePort();
    daemon = await start({ BOT_WEBHOOK_ENABLED: "1", BOT_WEBHOOK_PORT: String(webhookPort),
      NODE_OPTIONS: "--import=" + pathToFileURL(fixture).href });
    const bot = await createFixtureBot(daemon, workspace, address.port);
    const config = { botId: bot.id, name: "CI", prompt: "检查失败来源，给出报告。", triggerType: "webhook",
      projectPath: workspace, isolation: "worktree", webhookFilter: { gitHubCheck: { repository: "acme/fixture", pullNumber: 5 } } };
    await expect(daemon.rpc("bot.automation.create", { ...config, requireSignature: false })).rejects.toThrow();
    await expect(daemon.rpc("bot.automation.create", { ...config, isolation: "local" })).rejects.toThrow();
    const { automation, signingKey, webhookUrl } = await daemon.rpc<BotWebhookSecret>("bot.automation.create", config);
    expect(automation.enabled).toBe(false);
    expect(new URL(webhookUrl).port).toBe(String(webhookPort));
    expect(new URL(webhookUrl).hostname).toBe("127.0.0.1");
    await expect(daemon.rpc("bot.automation.update", { automationId: automation.id, requireSignature: false })).rejects.toThrow();
    await daemon.rpc("bot.automation.update", { automationId: automation.id, enabled: true });
    const body = JSON.stringify({ action: "completed", repository: repo, check_run: check });
    const signature = "sha256=" + createHmac("sha256", signingKey).update(body).digest("hex");
    const response = await fetch(webhookUrl, { method: "POST", body, headers: {
      "x-hub-signature-256": signature, "x-github-event": "check_run", "x-github-delivery": "check-1"
    } });
    const { runId } = await response.json() as { runId: string };
    expect(runId).toBeTruthy();
    const read = () => daemon!.rpc<BotRun>("bot.run.get", { runId });
    const poll = { timeout: 25_000, interval: 200 };
    await expect.poll(async () => {
      const r = await read();
      return r.error || r.status;
    }, poll).toBe("waiting_approval");
    const first = await read();
    const approvals = await daemon.rpc<Array<{ approvalId: string; taskId: string; summary: string }>>("approval.list");
    const approval = approvals.find(a => a.taskId === first.taskId)!;
    expect(approval.summary).toContain("acme/fixture#5");
    expect(approval.summary).toContain(sha.slice(0, 10));
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    if (moved) fs.writeFileSync(movedFile, "yes");
    await daemon.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
    await expect.poll(async () => (await read()).status, poll).toBe(moved ? "failed" : "completed");
    const final = await read();
    expect(final.gitHubCheck?.pullUrl).toBe("https://github.com/acme/fixture/pull/5");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(moved ? 1 : 2);
    await expect(daemon.rpc("task.setPlanApproval", { taskId: first.taskId, required: false })).rejects.toThrow();
    if (moved) {
      expect(final.review).toBeUndefined();
      expect(requests).toHaveLength(0);
    } else {
      expect(requests).toHaveLength(1);
      expect(final.review?.state).toBe("pending");
      expect(final.checkpoint?.baseRef).toBe(sha);
      const history = await daemon.rpc<TaskEventsResult>("task.events", { taskId: first.taskId, tail: true });
      expect(history.checkpoint?.gitHubCheck).toEqual(final.gitHubCheck);
      expect(JSON.stringify(history.events.at(-1)?.event)).toContain("https://github.com/acme/fixture/pull/5");
      fs.writeFileSync(movedFile, "yes");
      await expect(daemon.rpc("worktree.apply", { taskId: first.taskId })).rejects.toThrow(/GitHub/);
      await expect(daemon.rpc("bot.run.review", { runId, attemptId: final.review!.attemptId, decision: "accepted" })).rejects.toThrow();
      expect((await read()).review?.state).toBe("superseded");
    }
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);
