import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import { REMOTE_ERRORS } from "@myagent/protocol-sdk";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-remote-pairing-"));
const account = {
  linked: true,
  userId: "user-1",
  email: "pair@example.invalid",
  cloudUrl: "https://relay-a.example.invalid"
};
const scope = {
  enabled: true,
  e2eeV2: "on" as "off" | "on" | "only",
  allowApprovals: true,
  allowDispatch: true,
  allowedProjects: [] as string[]
};

const sockets: Array<EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }> = [];
class FakeWebSocket extends EventEmitter {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FakeWebSocket.OPEN;
  close = vi.fn(() => { this.readyState = FakeWebSocket.CLOSED; });
  ping = vi.fn();
  terminate = vi.fn();
  send = vi.fn();
  constructor(public readonly url: string) {
    super();
    sockets.push(this);
  }
}

vi.mock("ws", () => ({ WebSocket: FakeWebSocket }));
vi.mock("./cloud-session.js", () => ({
  cloudSession: {
    status: () => ({ ...account }),
    getAccessToken: async () => "access-token",
    getCloudUrl: () => account.cloudUrl
  }
}));
vi.mock("./settings.js", () => ({
  engineSettings: {
    get: () => ({ remote: scope }),
    onChange: vi.fn()
  }
}));
vi.mock("../db/sqlite.js", () => ({ daemonDb: { getTask: vi.fn() } }));
vi.mock("./push.js", () => ({
  pushManager: {
    tokenOf: () => null,
    send: vi.fn(),
    unregister: vi.fn(),
    registrationKey: () => null
  }
}));

let manager: typeof import("./remote.js").remoteManager;
let fetchMock: ReturnType<typeof vi.fn>;
const emitLocalEvent = vi.fn();

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  manager = (await import("./remote.js")).remoteManager;
  manager.attachHub({ attachClient: vi.fn(), emitLocalEvent });
});

beforeEach(() => {
  sockets.length = 0;
  fetchMock.mockReset();
  emitLocalEvent.mockReset();
  account.linked = true;
  account.userId = "user-1";
  account.email = "pair@example.invalid";
  account.cloudUrl = "https://relay-a.example.invalid";
  scope.enabled = true;
  scope.e2eeV2 = "on";
});

afterAll(() => {
  manager.stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

test("re-registers host automatically when relay rejects stale hostToken with INVALID_TOKEN", async () => {
  let hostCount = 0;
  let pairAttempts = 0;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/v1/remote/hosts")) {
      hostCount += 1;
      return Response.json({ hostId: `host_${hostCount}`, hostToken: `token_${hostCount}_0123456789abcdef` });
    }
    if (url.endsWith("/v1/remote/pairings") && init?.method === "POST") {
      pairAttempts += 1;
      if (pairAttempts === 1) {
        return Response.json(
          { error: { code: REMOTE_ERRORS.INVALID_TOKEN, message: "宿主凭证无效或不属于当前账号" } },
          { status: 401 }
        );
      }
      return Response.json({
        pairingId: "pair_recovered",
        code: "RECV99",
        expiresAt: Date.now() + 300_000
      });
    }
    return Response.json({ pairings: [] });
  });

  // Seed a stale hostToken
  const internal = manager as unknown as {
    store: { hostId: string | null; hostToken: string | null; account: string | null; userId?: string | null; cloudUrl?: string | null; pairings: Record<string, unknown> };
  };
  internal.store.hostId = "host_stale";
  internal.store.hostToken = "token_stale_0123456789abcdef";
  internal.store.account = account.email;
  internal.store.userId = account.userId;
  internal.store.cloudUrl = account.cloudUrl;

  const result = await manager.pair();
  assert.equal(result.pairingId, "pair_recovered");
  assert.equal(result.code, "RECV99");
  assert.equal(result.offerVersion, 2);
  assert.equal(hostCount, 1);
  assert.equal(pairAttempts, 2);
  assert.equal(internal.store.hostId, "host_1");
  assert.ok(emitLocalEvent.mock.calls.some(([ev]) => ev?.type === "remote.updated"));
});

test("resets cached host credentials when cloud relay URL changes and prunes expired unclaimed pairings", async () => {
  let hostCount = 0;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/v1/remote/hosts")) {
      hostCount += 1;
      return Response.json({ hostId: `host_url_${hostCount}`, hostToken: `token_url_${hostCount}_0123456789abcdef` });
    }
    if (url.endsWith("/v1/remote/pairings") && init?.method === "POST") {
      return Response.json({
        pairingId: "pair_new_relay",
        code: "NEW222",
        expiresAt: Date.now() + 300_000
      });
    }
    return Response.json({ pairings: [] });
  });

  // Switch relay URL while keeping the same email
  account.cloudUrl = "https://relay-b.example.invalid";
  const result = await manager.pair();
  assert.equal(hostCount, 1);
  assert.ok(result.url.startsWith("https://relay-b.example.invalid/v1/remote/pair?code=NEW222#pk="));

  // Add an expired unclaimed pairing and verify status() prunes it
  const internal = manager as unknown as {
    store: { pairings: Record<string, { v: 2; createdAt: number; expiresAt: number; clientName: string; pairedAt: number | null; revoked: boolean }> };
  };
  internal.store.pairings.expired_offer = {
    v: 2,
    createdAt: Date.now() - 600_000,
    expiresAt: Date.now() - 1000,
    clientName: "",
    pairedAt: null,
    revoked: false
  };

  const status = await manager.status();
  assert.equal(status.pairings.some((p) => p.id === "expired_offer"), false);
  assert.equal(status.pairings.some((p) => p.id === "pair_new_relay"), true);
});
