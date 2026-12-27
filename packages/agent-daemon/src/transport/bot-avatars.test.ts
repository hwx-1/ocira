import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOT_AVATAR_IDS, type BotInfo, type BotPackageBundle, type BotTemplate } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon, type IsolatedDaemon } from "../testing/isolated-daemon.js";

test("Bot portraits survive creation, unrelated updates, bundle transfer and restart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-portraits-"));
  const start = () => startIsolatedDaemon({ env: {
    MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"), BOT_WEBHOOK_ENABLED: "0"
  } });
  let app: IsolatedDaemon | undefined;
  try {
    app = await start();
    const templates = await app.rpc<BotTemplate[]>("bot.templates");
    expect(templates.length).toBeGreaterThan(0);
    for (const t of templates) expect(BOT_AVATAR_IDS).toContain(t.avatar);
    const a = await app.rpc<BotInfo>("bot.create", { name: "Helper" });
    expect(a.avatar).toBe("bot");
    const review = await app.rpc<BotInfo>("bot.create", { templateId: "pr-review", createSchedules: false });
    expect(review.avatar).toBe("shield");
    const third = await app.rpc<BotInfo>("bot.create", { name: "Another", avatar: "   " });
    expect(third.avatar).toBe("search");
    const old = await app.rpc<BotInfo>("bot.create", { name: "Legacy", avatar: "clawhauser-3d", templateId: "pr-review" });
    const renamed = await app.rpc<BotInfo>("bot.update", { botId: old.id, name: "Renamed" });
    expect(renamed.avatar).toBe("clawhauser-3d");
    await app.rpc("bot.update", { botId: a.id, avatar: "sparkles" });
    const bundle = await app.rpc<BotPackageBundle>("bot.export", { botId: a.id });
    expect(bundle.avatar).toBe("sparkles");
    const copy = await app.rpc<BotInfo>("bot.import", { bundle, name: "Copy" });
    expect(copy.avatar).toBe("sparkles");
    await app.stop();
    app = await start();
    expect(await app.rpc("bot.get", { botId: copy.id })).toMatchObject({ avatar: "sparkles" });
    expect(await app.rpc("bot.list")).toContainEqual(expect.objectContaining({ id: old.id, avatar: "clawhauser-3d" }));
  } finally {
    await app?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60000);
