import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BotFileKind, BotFileView, BotInfo } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon, type IsolatedDaemon } from "../testing/isolated-daemon.js";

test("Bot 文件保存后可跨列表刷新和引擎重启读回，失败不清空文件或影响同名 Bot", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-files-"));
  const start = () => startIsolatedDaemon({ env: {
    MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"), BOT_WEBHOOK_ENABLED: "0"
  } });
  let app: IsolatedDaemon | undefined;
  try {
    app = await start();
    const a = await app.rpc<BotInfo>("bot.create", { name: "QA", persona: "原始职责" });
    const b = await app.rpc<BotInfo>("bot.create", { name: "QA", persona: "另一位", enabled: false });
    const botId = a.id;
    const files: Record<BotFileKind, string> = {
      "SOUL.md": "# SOUL — QA\n\n更新职责\n- 逐条验证\n",
      "MEMORY.md": "# MEMORY\n\n仅本机保留的约定\n"
    };
    const other = await Promise.all(Object.keys(files).map(file =>
      app!.rpc<BotFileView>("bot.files.get", { botId: b.id, file })));
    for (const [file, content] of Object.entries(files)) {
      const input = { botId, file, content };
      expect(await app.rpc("bot.files.save", input)).toMatchObject(input);
      expect(fs.readFileSync(path.join(a.directory, file), "utf8")).toBe(content);
      await expect(app.rpc("bot.files.save", { botId, file })).rejects.toThrow(/字符串/);
      await expect(app.rpc("bot.files.save", { ...input, content: "中".repeat(22000) })).rejects.toThrow(/64 KiB/);
    }
    await app.rpc("bot.update", { botId, name: "QA2" });
    await app.stop();
    app = await start();
    expect(await app.rpc("bot.list")).toContainEqual(b);
    for (const [file, content] of Object.entries(files)) {
      expect(await app.rpc("bot.files.get", { botId, file })).toMatchObject({ botId, file, content });
    }
    for (const saved of other) {
      expect(await app.rpc("bot.files.get", { botId: b.id, file: saved.file })).toEqual(saved);
    }
    const clear = { botId, file: "SOUL.md", content: "" };
    await app.rpc("bot.files.save", clear);
    await app.rpc("bot.list");
    expect(await app.rpc("bot.files.get", clear)).toMatchObject(clear);
  } finally {
    await app?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45000);
