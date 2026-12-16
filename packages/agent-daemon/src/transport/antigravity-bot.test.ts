import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { BotInfo, GroupInfo, LocalScanResult, ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";
import { nodeCliFixture } from "../testing/windows-environment.js";

// 真实的 RPC、SQLite、Bot 和群聊。只有 agy 使用临时替身，避免依赖个人账号和额度。
test("扫描 Antigravity、导入、建 Bot 和群聊时逐个保持所选型号", async ({ onTestFinished }) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-test-agy-"));
  onTestFinished(() => fs.rmSync(bin, { recursive: true, force: true }));
  const agy = path.join(bin, "agy");
  fs.writeFileSync(agy, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const emit = event => console.log(JSON.stringify(event));
if (args[0] === "models") {
  console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");
  console.log("claude-opus-5-5-medium\\tClaude Opus 5.5 (Medium)");
  if (fs.existsSync(path.join(__dirname, "offline"))) process.exitCode = 1;
} else {
  const prompt = fs.readFileSync(0, "utf8");
  const model = args[args.indexOf("--model") + 1];
  if (!prompt || !args.includes("--model") || !args.includes("stream-json")) process.exit(2);
  emit({ event: "init", init: { model } });
  emit({ event: "step_update", step_update: { text_delta: "intermediate" } });
  if (prompt.includes("test-quota")) {
    emit({ event: "result", result: { status: "ERROR", error: "Your AI credits balance is too low to continue." } });
    process.exitCode = 3;
  } else {
    emit({ event: "result", result: {
      status: "SUCCESS", response: "reply " + model, conversation_id: "abc",
      usage: { input_tokens: 10, cache_read_tokens: 4, output_tokens: 2 }
    } });
  }
}
`, { mode: 0o700 });
  const daemon = await startIsolatedDaemon({
    env: {
      ...nodeCliFixture(agy),
      PATH: [bin, path.dirname(process.execPath), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(path.delimiter),
      BOT_WEBHOOK_ENABLED: "0"
    }
  });
  onTestFinished(daemon.stop);
  const { rpc } = daemon;
  const logs = path.join(daemon.home, "..", ".gemini", "antigravity", "brain", "old", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), JSON.stringify({ model: "old-model" }));
  const scan = () => rpc<LocalScanResult>("local.scanAgents");
  const { agents } = await scan();
  expect(agents.map((a) => a.kind)).toEqual(expect.arrayContaining([
    "claude-code", "codex", "trae", "doubao", "antigravity", "openclaw", "cursor", "windsurf",
    "gemini-cli", "opencode", "ollama", "lm-studio"
  ]));
  expect(agents.flatMap((a) => a.models ?? []).some((m) => m.origin === "catalog")).toBe(false);
  const app = agents.find((a) => a.kind === "antigravity")!;
  expect(app).toMatchObject({ installed: true, importable: true, binPath: agy, authStatus: "logged_in" });
  expect(app.defaultModel).toBeUndefined();
  expect(app.models?.map((m) => m.id)).toEqual(["gemini-4-neon-high", "claude-opus-5-5-medium"]);
  const connect = (model: string) => rpc<ModelPoolSnapshot>("local.importAgent", { kind: app.kind, binPath: app.binPath, model });
  await expect(connect("old-model")).rejects.toThrow("当前 Antigravity 账号未列出该模型");
  const { logicalModels } = await rpc<ModelPoolSnapshot>("models.snapshot");
  expect(logicalModels.some((m) => m.id === "local-antigravity-old-model")).toBe(false);

  const expertId = (await rpc<{ id: string }[]>("experts.list"))[0].id;
  const bots = [];
  for (const model of app.models!) {
    const snapshot = await connect(model.id);
    const route = snapshot.taskModels?.find((m) => m.source === "local" && m.actualModelName === model.id);
    expect(route?.available).toBe(true);
    const bot = await rpc<BotInfo>("bot.create", { name: model.id, expertId, preferredModelId: route?.logicalModelId });
    expect(bot.preferredModelId).toBe("local-antigravity-" + model.id);
    bots.push(bot);
  }
  const rescanned = (await scan()).agents.find((a) => a.kind === app.kind)!;
  expect(rescanned.models?.map((m) => m.logicalModelId)).toEqual(bots.map((b) => b.preferredModelId));
  const group = await rpc<GroupInfo>("group.create", {
    name: "test", projectPath: daemon.workspace, memberIds: bots.map((b) => b.id)
  });
  const send = async (content: string) => {
    const { messageId } = await rpc<{ messageId: number }>("group.send", { content, groupId: group.id, mode: "chat" });
    return vi.waitFor(async () => {
      const { messages } = await rpc<{ messages: { id: number; botId: string; content: string }[] }>("group.messages", { groupId: group.id });
      const replies = messages.filter((m) => m.id > messageId);
      expect(replies).toHaveLength(bots.length);
      return replies;
    }, { timeout: 5000 });
  };
  const replies = await send("@all reply");
  for (const bot of bots) {
    expect(replies.find((m) => m.botId === bot.id)).toMatchObject({
      sender: "bot", content: "reply " + bot.name, meta: { modelId: bot.preferredModelId }
    });
  }
  for (const failure of await send("@all test-quota")) {
    expect(failure).toMatchObject({ sender: "system", content: expect.stringContaining("credits balance") });
  }
  fs.writeFileSync(path.join(bin, "offline"), "");
  const offline = (await scan()).agents.find((a) => a.kind === app.kind)!;
  expect(offline).toMatchObject({ authStatus: "unknown", models: [] });
  await expect(connect("gemini-4-neon-high")).rejects.toThrow("无法获取 Antigravity 账号模型");
}, 30_000);
