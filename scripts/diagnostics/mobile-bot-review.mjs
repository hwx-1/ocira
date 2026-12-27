// Run from the repo root with Node after building the SDK and installing the app dependencies.
// Exercise the mobile client, a real loopback relay and two successive daemon processes.
// Only the model, GitHub responses and the Expo random source are substituted.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const daemonRequire = createRequire(path.join(root, "packages/agent-daemon/package.json"));
const relayRequire = createRequire(path.join(root, "apps/cloud-relay/package.json"));
const { buildSync } = createRequire(path.join(root, "apps/harmony/web/package.json"))("esbuild");
await import(pathToFileURL(daemonRequire.resolve("tsx")).href);
const fixture = name => import("../../packages/agent-daemon/src/testing/" + name + ".ts");
const { startIsolatedDaemon, freePort } = await fixture("isolated-daemon");
const { windowsTestHome } = await fixture("windows-environment");
const Database = daemonRequire("better-sqlite3");
globalThis.WebSocket = daemonRequire("ws").WebSocket;
const host = "127.0.0.1";

async function waitFor(label, read) {
  const end = Date.now() + 35_000;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await sleep(120);
  }
  throw new Error("Timed out waiting for " + label);
}

async function mobileClient(dir) {
  const random = path.join(dir, "random.mjs");
  fs.writeFileSync(random, "export { randomBytes as getRandomBytes, randomUUID } from 'node:crypto';");
  const outfile = path.join(dir, "mobile.mjs");
  buildSync({
    stdin: {
      contents: 'export * from "./remote/remote-client"; export * from "./remote/remote-snapshots"; export * from "./tasks/bot-review";',
      resolveDir: path.join(root, "packages/mobile-shared/src")
    },
    platform: "node", bundle: true, format: "esm", outfile, alias: { "expo-crypto": random }
  });
  return import(pathToFileURL(outfile).href);
}

async function startRelay(dir, env) {
  const port = await freePort();
  const base = "http://" + host + ":" + port;
  const child = spawn(process.execPath, ["--import", pathToFileURL(relayRequire.resolve("tsx")).href,
    path.join(root, "apps/cloud-relay/src/index.ts")], {
    cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    // Deliberately omit real database, mail, OAuth, storage and model credentials.
    env: { ...env, NODE_ENV: "test", CLOUD_RELAY_HOME: path.join(dir, "relay"),
      CLOUD_RELAY_PORT: String(port), CLOUD_RELAY_HOST: host, CLOUD_RELAY_PUBLIC_URL: base, WEB_APP_URL: base }
  });
  let log = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { log += chunk; });
  child.stderr.resume();
  async function post(endpoint, data) {
    const response = await fetch(base + endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
    });
    assert.ok(response.ok, endpoint + " returned " + response.status);
    return response.json();
  }
  return {
    base,
    async login() {
      await waitFor("local relay", async () => {
        assert.equal(child.exitCode, null, "Local relay exited before startup");
        return fetch(base + "/healthz").then(r => r.ok, () => false);
      });
      const email = "paired-device@example.invalid";
      await post("/v1/auth/email-code/send", { email });
      const code = await waitFor("fixture login", () => /验证码 → paired-device@example\.invalid: (\d{6})/.exec(log)?.[1]);
      return post("/v1/auth/email-code/login", { email, code, deviceName: "test" });
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  };
}

function modelServer(onRequest) {
  return createServer((req, res) => {
    req.resume();
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    onRequest();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta, finish_reason }]
    }) + "\n\n");
    send({ role: "assistant" });
    send({ content: "已核对接口约定。" });
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
}

function preparePullRequest(dir, workspace, env) {
  fs.mkdirSync(workspace);
  const git = (...args) => execFileSync("git", args, { cwd: workspace, env, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q", "-b", "fixture");
  git("config", "user.name", "Ocira test");
  git("config", "user.email", "qa@example.invalid");
  git("commit", "-qm", "base", "--allow-empty");
  git("remote", "add", "origin", "https://github.com/acme/fixture.git");
  const sha = git("rev-parse", "HEAD");
  const repo = { full_name: "acme/fixture" };
  const check = { id: 77, name: "unit", head_sha: sha, status: "completed", conclusion: "failure",
    pull_requests: [{ number: 5, head: { sha } }] };
  const moved = path.join(dir, "moved");
  const mock = path.join(dir, "github.mjs");
  fs.writeFileSync(mock, `
    import { existsSync } from "node:fs";
    const local = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input.url || input);
      if (url.hostname === "127.0.0.1") return local(input, init);
      if (url.origin !== "https://api.github.com") throw new Error("Offline test");
      if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [${JSON.stringify(check)}] });
      const repo = ${JSON.stringify(repo)};
      const sha = existsSync(${JSON.stringify(moved)}) ? "f".repeat(40) : "${sha}";
      return Response.json({ state: "open", number: 5, base: { repo }, head: { sha, repo } });
    };`);
  return { mock, git, sha, advance: () => fs.writeFileSync(moved, "yes"),
    body: JSON.stringify({ action: "completed", repository: repo, check_run: check }) };
}

async function trigger(rpc, workspace, port, pr) {
  const model = "fixture";
  await rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768, capabilities: ["tool_use", "coding"] });
  await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
    baseUrl: "http://" + host + ":" + port + "/v1", actualModelName: model, apiKey: "fixture" });
  const [expert] = await rpc("experts.list");
  const bot = await rpc("bot.create", { name: "接口维护", projectPath: workspace, expertId: expert.id,
    approvalMode: "policy", preferredModelId: model });
  const { automation, signingKey, webhookUrl } = await rpc("bot.automation.create", {
    botId: bot.id, name: "CI", prompt: "核对接口约定。", triggerType: "webhook", projectPath: workspace,
    isolation: "worktree", webhookFilter: { gitHubCheck: { repository: "acme/fixture", pullNumber: 5 } }
  });
  assert.equal(automation.enabled, false);
  assert.equal(new URL(webhookUrl).hostname, host);
  await rpc("bot.automation.update", { automationId: automation.id, enabled: true });
  const signature = "sha256=" + createHmac("sha256", signingKey).update(pr.body).digest("hex");
  const result = await fetch(webhookUrl, { method: "POST", body: pr.body, redirect: "error", headers: {
    "x-hub-signature-256": signature, "x-github-event": "check_run", "x-github-delivery": "local-check"
  } });
  assert.ok(result.ok);
  const { runId } = await result.json();
  assert.ok(runId);
  return () => rpc("bot.run.get", { runId });
}

function audit(file, moved) {
  const db = new Database(file, { readonly: true });
  try {
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(db.prepare("SELECT round, status FROM task_attempts ORDER BY round").raw().all(),
      [[1, "completed"], [2, "completed"]]);
    assert.deepEqual(db.prepare("SELECT decision FROM bot_run_receipts ORDER BY id").pluck().all(),
      ["returned", moved ? null : "accepted"]);
    assert.deepEqual(db.prepare("SELECT superseded FROM github_check_sources").pluck().all(), [Number(moved)]);
    assert.deepEqual(db.prepare("SELECT count(*), count(return_attempt_id) FROM worker_instructions").raw().get(), [2, 1]);
    assert.equal(db.prepare("SELECT count(*) FROM worktree_applications").pluck().get(), 0);
  } finally { db.close(); }
}

for (const moved of [false, true]) {
  test("paired mobile review survives a restart and " + (moved ? "refuses a changed PR" : "accepts the same PR revision"), async () => {
    const temp = path.resolve(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(temp, "ocira-mobile-review-"));
    const workspace = path.join(dir, "project");
    const home = path.join(dir, "host");
    const dbFile = path.join(home, "engine.db");
    const env = { PATH: process.env.PATH, HOME: dir, ...windowsTestHome(dir), GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1" };
    let requests = 0;
    const model = modelServer(() => { requests++; });
    let relay, daemon, phone;
    try {
      const mobile = await mobileClient(dir);
      const pr = preparePullRequest(dir, workspace, env);
      fs.mkdirSync(home);
      model.listen(0, host);
      await once(model, "listening");
      relay = await startRelay(dir, env);
      const session = await relay.login();
      const rpc = (method, params) => daemon.rpc(method, params);
      const settings = remote => rpc("settings.update", { patch: { remote } });
      const start = async () => {
        daemon = await startIsolatedDaemon({ workspace, startupTimeoutMs: 45_000, env: {
          MYAGENT_HOME: home, DAEMON_DB_PATH: dbFile, EXPERTS_DIR: path.join(home, "experts"),
          NODE_OPTIONS: "--import=" + pathToFileURL(pr.mock).href, GIT_ALLOW_PROTOCOL: "file",
          BOT_WEBHOOK_ENABLED: "1", BOT_WEBHOOK_PORT: String(await freePort())
        } });
        await rpc("cloud.session", { cloudUrl: relay.base, session });
      };
      await start();
      await settings({ enabled: true, e2eeV2: "on", allowDispatch: false, allowApprovals: false, allowedProjects: [workspace] });
      const offer = mobile.parsePairingLink((await rpc("remote.pair")).url);
      assert.ok(offer?.hostPublicKeyB64);
      const pairing = await mobile.claimPairing({ ...offer, relay: relay.base, accessToken: session.accessToken, clientName: "test" });
      phone = new mobile.RemoteEngineClient();
      const connect = async () => {
        await phone.connect(pairing);
        await waitFor("paired client", () => phone.connected);
        assert.equal(phone.protocol, 2);
        assert.ok(phone.capabilities.includes(mobile.REVIEW_CAPABILITY));
        assert.ok(phone.capabilities.includes("remote.tasks.snapshot.v1"));
      };
      await connect();
      const snapshots = mobile.createRemoteSnapshots();
      const read = await trigger(rpc, workspace, model.address().port, pr);
      const approve = async () => {
        const run = await waitFor("plan approval", async () => {
          const row = await read();
          assert.notEqual(row.status, "failed", row.error);
          return row.status === "waiting_approval" && row;
        });
        const approval = (await rpc("approval.list")).find(a => a.taskId === run.taskId);
        assert.ok(approval?.summary.includes("acme/fixture#5") && approval.summary.includes(pr.sha.slice(0, 10)));
        const decision = { approvalId: approval.approvalId, approved: true };
        await assert.rejects(phone.request("approval.resolve", decision));
        await rpc("approval.resolve", decision);
        return waitFor("result", async () => {
          const row = await read();
          assert.notEqual(row.status, "failed", row.error);
          return row.review?.state === "pending" && row;
        });
      };
      const first = await approve();
      assert.equal(requests, 1);
      const { taskId } = first;
      const receipt = async () => {
        let row;
        await snapshots.refresh("fixture", phone, view => {
          row = view.tasks.find(task => task.id === taskId);
        }, error => { throw error; });
        assert.ok(row);
        return mobile.currentBotReview(row);
      };
      const review = (attemptId, decision) => phone.request("task.reviewBotResult", { taskId, attemptId, decision });
      const before = await receipt();
      assert.equal(before.canReview, false);
      assert.equal(before.delivery, "task_branch");
      assert.ok(before.commitSha);
      assert.equal(mobile.reviewPullUrl(before.pullRequest), "https://github.com/acme/fixture/pull/5");
      assert.equal(before.pullRequest.headSha, pr.sha);
      await assert.rejects(review(before.attemptId, "accepted"), /验收/);
      // Permission changes replace the host stream. Wait for the authenticated
      // replacement instead of reading from the previous session's snapshot.
      const changePermissions = async patch => {
        let reconnected = false;
        const unsubscribe = phone.onState(state => { if (state === "connected") reconnected = true; });
        try {
          await settings(patch);
          await waitFor("permission handshake", () => reconnected && phone.connected);
          snapshots.clear();
        } finally {
          unsubscribe();
        }
      };
      await changePermissions({ allowBotReview: true });
      const active = await receipt();
      assert.ok(active.canReview && !active.canFollowUp);
      mobile.validateReviewReply(active, "returned", await review(active.attemptId, "returned"));
      const input = { taskId, returnAttemptId: active.attemptId, prompt: "补充边界用例。" };
      await assert.rejects(phone.request("task.followUp", input));
      assert.equal((await read()).checkpoint.round, 1);

      phone.disconnect();
      await daemon.stop();
      daemon = undefined;
      await start();
      await connect();
      assert.equal((await receipt()).state, "returned");
      await changePermissions({ allowDispatch: true });
      const send = () => phone.request("task.followUp", input);
      const both = await Promise.all([send(), send()]);
      assert.ok(both[0].instructionId);
      assert.equal(both[0].instructionId, both[1].instructionId);
      assert.deepEqual(both.map(reply => reply.duplicated).sort(), [false, true]);
      await assert.rejects(phone.request("task.followUp", { ...input, prompt: "另一份补充" }), /不一致/);
      const next = await approve();
      assert.equal(next.taskId, taskId);
      assert.notEqual(next.workerId, first.workerId);
      const current = await receipt();
      assert.equal(current.round, 2);
      assert.equal(current.pullRequest.headSha, pr.sha);
      assert.notEqual(current.attemptId, active.attemptId);
      await assert.rejects(review(active.attemptId, "accepted"), /变化|过期/);
      if (moved) {
        pr.advance();
        await assert.rejects(review(current.attemptId, "accepted"));
        assert.equal((await receipt()).state, "superseded");
      } else {
        const accepted = await review(current.attemptId, "accepted");
        assert.equal(accepted.state, "accepted");
        assert.equal((await review(current.attemptId, "accepted")).decidedAt, accepted.decidedAt);
        phone.disconnect();
        await connect();
        assert.equal((await receipt()).state, "accepted");
      }
      assert.equal(requests, 2, "Each approved round should invoke the model exactly once");
      assert.equal(pr.git("rev-parse", "HEAD"), pr.sha);
      assert.equal(pr.git("status", "--porcelain"), "");
      audit(dbFile, moved);
    } finally {
      phone?.disconnect();
      await daemon?.stop();
      await relay?.stop();
      model.closeAllConnections();
      model.close();
      if (path.dirname(dir) === temp && path.basename(dir).startsWith("ocira-mobile-review-")) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
}
