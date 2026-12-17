import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import type { BotRun, TaskEventsResult } from "@myagent/protocol-sdk";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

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

  const start = () => startIsolatedDaemon({ workspace, env: {
    MYAGENT_HOME: home, DAEMON_DB_PATH: file, EXPERTS_DIR: path.join(home, "experts"), BOT_WEBHOOK_ENABLED: "0"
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

it("persists a returned Bot result through restart and accepts only the reviewed follow-up", async () => {
  const { workspace, requests, start, address, dispose } = await modelFixture();
  let daemon: IsolatedDaemon | undefined;
  try {
    daemon = await start();
    const model = "fixture-a";
    await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768, capabilities: ["tool_use", "coding"] });
    await daemon.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, actualModelName: model, apiKey: "fixture" });
    const [expert] = await daemon.rpc<Array<{ id: string }>>("experts.list");
    const bot = await daemon.rpc<{ id: string }>("bot.create", { name: "接口维护", projectPath: workspace,
      expertId: expert.id, approvalMode: "policy", preferredModelId: model });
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
    expect(next.workerId).toBe(forwarded.workerId);
    expect(next.review?.attemptId).not.toBe(first.review!.attemptId);
    await expect(decide(first.review!.attemptId, "accepted")).rejects.toThrow();
    const accepted = await decide(next.review!.attemptId, "accepted");
    expect(accepted.review?.state).toBe("accepted");
    expect(await decide(next.review!.attemptId, "accepted")).toEqual(accepted);
    expect(requests).toHaveLength(2);
  } finally {
    await daemon?.stop();
    dispose();
  }
}, 100_000);
