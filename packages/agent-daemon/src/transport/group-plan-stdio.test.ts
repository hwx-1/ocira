import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { GroupBoardTaskView, GroupMessagesResult } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

type Chat = { model: string; stream: boolean; messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[] };

// Script only the model. Use the real RPC, group scheduler, tool dispatch, Git worktrees and SQLite.
test("a single start resumes the reviewed branch, edits once and tests the actual new version", async () => {
  const gitEnv = { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@invalid",
    GIT_COMMITTER_EMAIL: "test@invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  const app = await startIsolatedDaemon({ transport: "stdio", env: {
    ...gitEnv, BOT_WEBHOOK_ENABLED: "0", MYAGENT_ORCHESTRATOR_MODE: "single", SANDBOX_MODE: "workspace-write"
  } });
  const { workspace, rpc } = app;
  const actions: string[] = [];
  const observations: string[] = [];
  const reviewTools: string[][] = [];
  const verificationTools: string[][] = [];
  const roles = ["lead", "dev", "qa"];
  let reviews = 0;
  let groupId = "";
  let callNo = 0;
  const board = () => rpc<GroupBoardTaskView[]>("group.board.list", { groupId });
  const history = (limit = 300) => rpc<GroupMessagesResult>("group.messages", { groupId, limit });
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const wire: Chat = JSON.parse(Buffer.concat(chunks).toString());
      if (!wire.stream) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "summary", object: "chat.completion", created: 1, model: wire.model,
          choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
        return;
      }
      const role = wire.model.replace("plan-", "");
      const last = wire.messages.at(-1);
      const tool = (name: string, input: object) => ({ tool_calls: [{ id: "step" + ++callNo, index: 0, type: "function",
        function: { name, arguments: JSON.stringify(input) } }] });
      let answer: { content: string } | ReturnType<typeof tool>;
      if (role === "lead" && JSON.stringify(wire.messages).includes("REVIEW: BLOCKED")) {
        actions.push("review");
        reviewTools.push((wire.tools ?? []).map(t => t.function.name));
        const [edit, verify] = await board();
        const directive = { action: "work", items: [{ issue: "900px / 620px", editStepId: edit?.id, verifyStepId: verify?.id }] };
        // Deliberately omit every legacy keyword from the human answer.
        answer = { content: reviews++ ? "位置稳定。\nREVIEW: PASS" : "The tools moved.\nREVIEW: BLOCKED " + JSON.stringify(directive) };
      } else if (role === "lead") {
        actions.push("plan");
        answer = { content: "分工\n" + "```dispatch\n" + JSON.stringify([
          { id: "step1", bot: "dev", kind: "edit", goal: "实现布局", work: "新增 layout.css，写入初始布局", outputs: ["layout.css"] },
          { id: "step2", bot: "qa", kind: "verify", goal: "验证布局", work: "读取 layout.css 核对布局", dependsOn: ["step1"] }
        ]) + "\n```" };
      } else if (last?.role !== "tool") {
        actions.push(role);
        if (role === "qa") verificationTools.push((wire.tools ?? []).map(t => t.function.name));
        answer = role === "dev" && !reviews ? tool("fs_writeFile", {
          filePath: "layout.css", newContent: "/* BEFORE */\n", reason: "写入初版"
        }) : tool("fs_readFile", { filePath: "layout.css" });
      } else if (role === "dev" && reviews && JSON.stringify(last.content).includes("BEFORE")) {
        answer = tool("fs_writeFile", { filePath: "layout.css", newContent: "/* AFTER */\n", reason: "调整操作区" });
      } else {
        if (role === "qa") observations.push(JSON.stringify(last.content));
        answer = { content: role === "dev" ? "已更新 layout.css。" : "核对完成。\n[VERIFY_PASSED]" };
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta: object, finish_reason: string | null) => res.write("data: " + JSON.stringify({
        id: "request", model: wire.model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }]
      }) + "\n\n");
      emit({ role: "assistant" }, null);
      emit(answer, null);
      emit({}, "content" in answer ? "stop" : "tool_calls");
      res.end("data: [DONE]\n\n");
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  try {
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: workspace, env: { ...process.env, ...gitEnv }, stdio: "pipe", encoding: "utf8"
    }).trim();
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "init");
    const base = git("rev-parse", "HEAD");
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    await rpc("settings.update", { patch: { execution: { groupChatAutoDispatch: true }, approval: { policy: "never", allowedWritePaths: ["layout.css"] } } });
    const memberIds: string[] = [];
    for (const name of roles) {
      const id = "plan-" + name;
      await rpc("models.createLogicalModel", { id, displayName: id, capabilities: ["tool_use", "coding"] });
      await rpc("models.addEndpoint", { logicalModelId: id, providerType: "openai-compatible", baseUrl,
        actualModelName: id, apiKey: "fixture" });
      const bot = await rpc<{ id: string }>("bot.create", { name, preferredModelId: id, approvalMode: "policy" });
      memberIds.push(bot.id);
    }
    groupId = (await rpc<{ id: string }>("group.create", { name: "验收", projectPath: workspace,
      memberIds, coordinatorBotId: memberIds[0] })).id;
    async function waitFor(state: "paused" | "completed") {
      const deadline = Date.now() + 25_000;
      for (;;) {
        const result = await history();
        if (result.plan?.state === state) return result;
        if (Date.now() > deadline || result.plan?.state === "paused" && reviews > 1) {
          throw new Error(JSON.stringify({ state, actions, plan: result.plan, board: await board(),
            messages: result.messages.slice(-6).map(m => m.content.slice(-200)) }));
        }
        await delay(75);
      }
    }
    const send = (content: string, requestId: string) => rpc("group.send", { groupId, mode: "chat", content, requestId });
    await send("开始实现布局，补齐验收", "original");
    const paused = await waitFor("paused");
    expect(paused.plan, JSON.stringify({ actions, observations, board: await board(),
      messages: paused.messages.slice(-6).map(m => m.content.slice(-200)) })).toMatchObject({ continuation: "repair", reviewCount: 1 });
    const verdict = paused.messages.find(m => m.meta?.reviewVerdict === "BLOCKED");
    expect(verdict?.content).toBe("The tools moved.");
    expect(JSON.stringify((await history(1)).plan)).not.toContain("editStepId");
    expect((await history(1)).plan).toEqual(paused.plan);
    await send("开始", "resume");
    await send("开始", "resume");
    const completed = await waitFor("completed");
    expect(completed.plan).toMatchObject({ sourceId: paused.plan!.sourceId, reviewCount: 2 });
    expect(actions).toEqual(["plan", "dev", "qa", "review", "dev", "qa", "review"]);
    expect(reviewTools).toEqual([[], []]);
    for (const names of verificationTools) {
      expect(names).toContain("fs_readFile");
      expect(names).not.toContain("fs_writeFile");
      expect(names).not.toContain("fs_editFile");
    }
    expect(observations).toHaveLength(2);
    expect(observations[0]).toContain("BEFORE");
    expect(observations[1]).toContain("AFTER");
    expect((await board()).map(t => t.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(fs.existsSync(path.join(workspace, "layout.css"))).toBe(false);
  } finally {
    relay.closeAllConnections();
    relay.close();
    await app.stop();
  }
}, 85_000);
