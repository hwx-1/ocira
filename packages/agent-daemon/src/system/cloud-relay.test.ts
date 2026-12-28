import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CLOUD_ERRORS } from "@myagent/protocol-sdk";
import { CloudSessionStore, normalizeRelay } from "./cloud-session.js";
import { CloudRelay } from "./cloud-relay.js";
import { desktopBilling, readDesktopHistory } from "./cloud-desktop.js";
import { hostTransport } from "./host-http.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-relay-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const url = "https://relay.test";
const pair = (accessToken: string, ttl = 3600000, id = "a") => ({
  accessToken, accessExpiresAt: Date.now() + ttl, refreshToken: "rotate-" + accessToken,
  refreshExpiresAt: Date.now() + 86400000,
  user: { id, createdAt: 1, email: "user@example.test", emailVerified: true, displayName: "QA" }
});
function setup(send = vi.fn<typeof import("./host-http.js").hostFetch>(), ttl = 3600000) {
  const file = path.join(fs.mkdtempSync(path.join(root, "store-")), "session");
  const auth = new CloudSessionStore(file, send);
  const status = auth.set(url, pair("first", ttl));
  const scope = { accountId: "a", sessionId: status.sessionId };
  return { file, auth, scope, send, relay: new CloudRelay(auth, send) };
}

describe("engine-owned cloud session", () => {
  it("binds the relay-verified profile, never a caller-supplied identity", async () => {
    const { auth, send, scope, file } = setup();
    const proposed = pair("new", 3600000, "b");
    const original = fs.readFileSync(file, "utf8");
    send.mockResolvedValueOnce(Response.json({ ...proposed.user, id: "a" }));
    await expect(auth.login(url, proposed)).rejects.toThrow(/不匹配/);
    send.mockResolvedValueOnce(new Response("", { status: 401 }));
    await expect(auth.login(url, proposed)).rejects.toThrow(/核验失败/);
    expect(auth.status()).toMatchObject({ userId: "a", sessionId: scope.sessionId });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    send.mockResolvedValueOnce(Response.json({ ...proposed.user, displayName: "Verified" }));
    expect(await auth.login(url + "/", proposed)).toMatchObject({ userId: "b", displayName: "Verified" });
    expect(send).toHaveBeenLastCalledWith(url + "/v1/auth/me", expect.objectContaining({
      method: "GET", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer new" })
    }));
  });

  it("does not resurrect a delayed verified login after a competing switch", async () => {
    const { auth, send } = setup();
    const next = pair("new", 3600000, "b");
    let finish!: () => void;
    send.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(Response.json(next.user)); }));
    const login = auth.login(url, next);
    auth.set(url, pair("another", 3600000, "c"));
    finish();
    await expect(login).rejects.toThrow(/切换/);
    expect(auth.status().userId).toBe("c");
  });

  it("rotates once across independent reads, survives restart, and never returns tokens in status", async () => {
    const { auth, send, file, scope } = setup(undefined, 0);
    send.mockResolvedValueOnce(Response.json(pair("second")));
    expect(new Set(await Promise.all(Array.from({ length: 12 }, () => auth.getAccessToken())))).toEqual(new Set(["second"]));
    expect(send).toHaveBeenCalledOnce();
    expect(auth.status().sessionId).toBe(scope.sessionId);
    const restored = new CloudSessionStore(file, send);
    expect(await restored.getAccessToken()).toBe("second");
    expect(restored.status().sessionId).not.toBe(scope.sessionId);
    expect(JSON.stringify(restored.status())).not.toMatch(/second|accessToken|refreshToken/);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["session"]);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it("shares rotation across overlapping and late 401 reads and never replays a billing write", async () => {
    const { relay, send, scope, auth } = setup();
    const tokens: (string | null)[] = [];
    send.mockImplementation(async (path, init) => {
      if (path.endsWith("/refresh")) return Response.json(pair("second"));
      const token = new Headers(init.headers).get("authorization");
      tokens.push(token);
      return token === "Bearer first" || path.endsWith("/redeem")
        ? new Response(null, { status: 401 }) : Response.json({});
    });
    const result = await Promise.all([relay.request("/v1/a"), relay.request("/v1/b")]);
    expect(result.every(r => r.ok)).toBe(true);
    expect(tokens).toEqual(["Bearer first", "Bearer first", "Bearer second", "Bearer second"]);
    expect(await auth.getAccessToken("first")).toBe("second");
    await expect(desktopBilling(relay, { ...scope, cloudUrl: url, kind: "redeem", code: "abcdef" }))
      .resolves.toMatchObject({ ok: false, status: 401 });
    expect(send.mock.calls.filter(([path]) => path.endsWith("/refresh"))).toHaveLength(1);
    expect(send.mock.calls.filter(([path]) => path.endsWith("/redeem"))).toHaveLength(1);
  });

  it("distinguishes a network/proxy failure from a definitive rejection and publishes the transition", async () => {
    const { auth, send, file } = setup(undefined, 0);
    send.mockResolvedValueOnce(new Response("gateway blocked", { status: 403 }));
    expect(await auth.getAccessToken()).toBeNull();
    expect(auth.status()).toMatchObject({ state: "retry", linked: true });
    expect(fs.existsSync(file)).toBe(true);
    const restored = new CloudSessionStore(file, send);
    const transitions: boolean[] = [];
    restored.onTransition(() => {
      transitions.push(restored.status().linked);
      return () => { transitions.push(restored.status().linked); };
    });
    send.mockResolvedValueOnce(Response.json({ error: { code: CLOUD_ERRORS.INVALID_REFRESH_TOKEN } }, { status: 401 }));
    expect(await restored.getAccessToken()).toBeNull();
    expect(restored.status()).toMatchObject({ state: "expired", linked: false });
    expect(fs.existsSync(file)).toBe(false);
    expect(transitions).toEqual([true, false]);
  });

  it("does not reuse a consumed refresh token if the returned owner differs", async () => {
    const { auth, send } = setup(undefined, 0);
    send.mockResolvedValueOnce(Response.json(pair("other", 3600000, "b")));
    expect(await auth.getAccessToken()).toBeNull();
    expect(await auth.getAccessToken()).toBeNull();
    expect(auth.status().linked).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it("binds a read to the account and login generation even when the transport ignores abort", async () => {
    const { relay, send, auth, scope } = setup();
    send.mockImplementationOnce(async (_url, init) => {
      auth.set(url, pair("replacement"));
      expect(init.signal?.aborted).toBe(true);
      return Response.json({ events: [{ seq: 3 }], lastSeq: 3 });
    });
    const query = { ...scope, kind: "events", deviceId: "d", taskId: "t" };
    await expect(readDesktopHistory(relay, query)).resolves.toMatchObject({ ok: false, accountChanged: true });
    await expect(readDesktopHistory(new CloudRelay(auth, send), query)).resolves.toMatchObject({ accountChanged: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it("allows only named, bounded operations and strips upstream event payloads", async () => {
    const { relay, send, scope } = setup();
    const query = { ...scope, kind: "events", deviceId: "d", taskId: "t" };
    for (const extra of [{ path: "/v1/auth/me" }, { deviceId: ".." }, { taskId: "a/b" }, { limit: 201 }]) {
      expect(() => readDesktopHistory(relay, { ...query, ...extra })).toThrow();
    }
    await expect(desktopBilling(relay, { ...scope, kind: "overview", cloudUrl: "https://wrong.test" }))
      .resolves.toMatchObject({ accountChanged: true });
    await expect(relay.request("/v1/../auth")).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json({ events: [{ seq: 2, event: { secret: "upstream" } }], lastSeq: 2 }));
    await expect(readDesktopHistory(relay, query)).resolves.toEqual({ ok: true, data: { count: 1, lastSeq: 2 } });
    expect(send.mock.calls[0][0]).toBe(url + "/v1/history/tasks/d/t/events?limit=200");
    expect(send.mock.calls[0][1].redirect).toBe("error");
  });

  it("supports old message pages, rejects an explicit mismatch, and preserves HTTP status", async () => {
    const { relay, send, scope } = setup();
    const query = { ...scope, kind: "messages", conversationId: "old", before: "a&b" };
    const page = { messages: [], hasMore: false, nextCursor: null };
    send.mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ ...page, conversationId: "other" }))
      .mockResolvedValueOnce(new Response("opaque-secret", { status: 404 }));
    await expect(readDesktopHistory(relay, query)).resolves.toEqual({ ok: true, data: { ...page, conversationId: "old" } });
    expect(send.mock.calls[0][0]).toBe(url + "/v1/history/conversations/old/messages?limit=100&before=a%26b");
    await expect(readDesktopHistory(relay, query)).resolves.toMatchObject({ ok: false, status: 502 });
    await expect(readDesktopHistory(relay, query)).resolves.toMatchObject({ ok: false, status: 404, error: expect.not.stringContaining("opaque") });
  });
});

describe("host-only transport", () => {
  it("selects the macOS proxy before Bun sends a body, checks abort, and refuses ambiguous retries", async () => {
    const resolve = vi.fn(async () => "http://127.0.0.1:7890");
    const direct = vi.fn(async () => Response.json({}));
    const tunnel = vi.fn(async () => Response.json({}));
    const post = { method: "POST", body: "fixture" };
    const bun = hostTransport({ bun: true, resolve, direct, tunnel });
    await bun(url, post);
    expect(tunnel).toHaveBeenCalledWith(url, { ...post, redirect: "error" }, "http://127.0.0.1:7890");
    expect(direct).not.toHaveBeenCalled();
    const ctl = new AbortController();
    resolve.mockImplementationOnce(async () => { ctl.abort(); return "http://127.0.0.1:7890"; });
    await expect(bun(url, { ...post, signal: ctl.signal })).rejects.toThrow();
    const node = hostTransport({ bun: false, resolve, direct, tunnel });
    direct.mockRejectedValueOnce(Object.assign(new Error(), { code: "ECONNRESET" }));
    await expect(node(url, post)).rejects.toThrow();
    expect(tunnel).toHaveBeenCalledOnce();
    direct.mockRejectedValueOnce({ cause: { code: "ENOTFOUND" } });
    expect((await node(url, post)).ok).toBe(true);
    expect(tunnel).toHaveBeenCalledTimes(2);
    expect(() => normalizeRelay("http://relay.test")).toThrow();
    expect(() => normalizeRelay("https://user@relay.test")).toThrow();
    await bun(normalizeRelay("http://127.0.0.1:18000"), post);
    expect(tunnel).toHaveBeenCalledTimes(2);
  });
});
