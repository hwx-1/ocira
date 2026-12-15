import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatSendInput } from "@myagent/protocol-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-chat-prep-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "test.db");
let db: typeof import("../db/sqlite.js").daemonDb;
let accept: (this: unknown, ws: unknown, id: string, input: ChatSendInput) => Promise<void>;

beforeAll(async () => {
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  const { DaemonControlHub } = await import("./ws-server.js");
  accept = (DaemonControlHub.prototype as unknown as { acceptChatTurn: typeof accept }).acceptChatTurn;
});

afterAll(() => {
  db?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("ordinary chat preparation", () => {
  it("doesn't enumerate projects/plugins unless the user explicitly summons a skill", async () => {
    const skillDirectory = path.join(home, "skills", "explicit-fixture");
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(path.join(skillDirectory, "SKILL.md"),
      "---\nname: explicit-fixture\ndescription: fixture description\n---\nfixture skill body");
    const runChatStream = vi.fn();
    const localSkillScanOptions = vi.fn(() => ({ home, myagentHome: home }));
    const hub = {
      chatSessionForTurn: () => undefined, localSkillScanOptions,
      remotePairingIds: new Map(), runChatStream
    };
    const ws = { send: vi.fn() };
    const messages = [{ role: "user" as const, content: "Hello" }];
    for (const skillIds of [undefined, []]) await accept.call(hub, ws, "one", { messages, skillIds });
    expect(localSkillScanOptions).not.toHaveBeenCalled();
    expect(runChatStream).toHaveBeenCalledTimes(2);
    expect(runChatStream.mock.calls[0][3].system).not.toContain("fixture skill body");
    await accept.call(hub, ws, "two", { messages, skillIds: ["explicit-fixture"] });
    expect(localSkillScanOptions).toHaveBeenCalledOnce();
    expect(runChatStream.mock.calls[2][3].system).toContain("fixture skill body");
  });
});
