import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-runtime-"));
let db: typeof import("../../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../../testing/daemon-runtime.js").createTestRuntime;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "runtime.db"));
  ({ daemonDb: db } = await import("../../db/sqlite.js"));
  ({ createTestRuntime } = await import("../../testing/daemon-runtime.js"));
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function client() {
  return { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
}

it("releases only the disconnected client's chat streams, terminal leases and queue claims", async () => {
  const { terminalLeases } = await import("../../system/terminal-lease.js");
  const phone = client();
  const desktop = client();
  const runtime = createTestRuntime({
    clients: new Set([desktop]),
    remotePairingIds: new WeakMap([[phone, "pair"]])
  });
  const release = vi.spyOn(runtime.tasks.queue, "disconnect");
  const phoneChat = new AbortController();
  const desktopChat = new AbortController();
  runtime.chat.activeChats.set("remote", { controller: phoneChat, owner: phone, sessionId: "one" });
  runtime.chat.activeChats.set("local", { controller: desktopChat, owner: desktop, sessionId: "two" });
  runtime.terminal.remoteTerminals.set(phone, new Set(["one"]));
  terminalLeases.claim("one", "pair", "mobile");
  terminalLeases.claim("two", "other", "other-client");
  try {
    runtime.disconnect(phone);
    expect(phoneChat.signal.aborted).toBe(true);
    expect(desktopChat.signal.aborted).toBe(false);
    expect(runtime.terminal.remoteTerminals.has(phone)).toBe(false);
    expect(terminalLeases.describe("one").holder).toBeNull();
    expect(terminalLeases.describe("two").holder).toBe("other-client");
    expect(release).toHaveBeenCalledExactlyOnceWith(phone);
  } finally {
    terminalLeases.releaseAll("pair");
    terminalLeases.releaseAll("other");
  }
});

it("delivers local events only to authenticated clients of the originating runtime", () => {
  const desktop = client();
  const guest = client();
  const other = client();
  const runtime = createTestRuntime({ clients: new Set([desktop, guest]), isAuthed: ws => ws === desktop });
  createTestRuntime({ clients: new Set([other]) });
  const event = { type: "bot.updated", botId: "fixture" };
  runtime.events.emit(event);
  expect(desktop.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: event }));
  expect(guest.send).not.toHaveBeenCalled();
  expect(other.send).not.toHaveBeenCalled();
});
