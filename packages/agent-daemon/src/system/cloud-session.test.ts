import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-cloud-session-"));
process.env.MYAGENT_HOME = home;
let Store: typeof import("./cloud-session.js").CloudSessionStore;
beforeAll(async () => { ({ CloudSessionStore: Store } = await import("./cloud-session.js")); });
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
const session = (id: string, expiresIn: number) => ({
  accessToken: "access-" + id, refreshToken: "refresh-" + id,
  accessExpiresAt: Date.now() + expiresIn, refreshExpiresAt: Date.now() + 1_000_000,
  user: { id, email: id + "@example.test", emailVerified: true, displayName: id, createdAt: Date.now() }
});

describe("cloud session refresh", () => {
  it("does not relink an account logged out while its refresh is pending", async () => {
    const store = new Store();
    store.set("https://relay.test", session("alice", 0));
    let reply!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { reply = resolve; })));
    const old = store.getAccessToken();
    store.set("", null);
    reply(Response.json(session("alice", 500_000)));
    expect(await old).toBeNull();
    expect(store.status().linked).toBe(false);
  });
  it("doesn't share jobs or apply stale auth failures after an account switch", async () => {
    const store = new Store();
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { replies.push(resolve); })));
    store.set("https://first.test", session("alice", 0));
    const first = store.getAccessToken();
    store.set("https://second.test", session("bob", 0));
    const second = store.getAccessToken();
    replies[0](new Response(null, { status: 401 }));
    expect(await first).toBeNull();
    replies[1](Response.json(session("bob", 500_000)));
    expect(await second).toBe("access-bob");
    expect(store.status()).toMatchObject({ linked: true, userId: "bob", cloudUrl: "https://second.test" });
  });
});

it("does not treat an unreadable account binding as an explicit local sign-out", () => {
  const file = path.join(home, "unreadable-session.json");
  expect(new Store(file).status().state).toBe("signed-out");
  fs.writeFileSync(file, "{");
  const broken = new Store(file);
  expect(broken.status().state).toBe("expired");
  expect(broken.set("", null).state).toBe("signed-out");
});
