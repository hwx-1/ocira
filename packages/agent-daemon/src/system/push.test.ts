import assert from "node:assert/strict";
import { constants, generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-test-push-"));
const file = path.join(home, "service-account.json");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { OCIRA_HARMONY_PUSH_PROJECT_ID: "12345678", OCIRA_HARMONY_PUSH_SERVICE_ACCOUNT: file };
const token = "harmony-token-for-test-only";
const expo = "ExponentPushToken[not-a-real-token]";
const message = {
  title: "sensitive title",
  body: "sensitive command",
  data: { type: "approval.required", taskId: "task1", approvalId: "approval1", other: "sensitive extra" }
};
let PushManager: typeof import("./push.js").PushManager;
const post = vi.fn<typeof fetch>();
const response = (code: string, status = 200) => Response.json({ code, msg: "test", requestId: "1" }, { status });

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("OCIRA_HARMONY_PUSH_PROJECT_ID", env.OCIRA_HARMONY_PUSH_PROJECT_ID);
  vi.stubEnv("OCIRA_HARMONY_PUSH_SERVICE_ACCOUNT", file);
  fs.writeFileSync(file, JSON.stringify({
    project_id: env.OCIRA_HARMONY_PUSH_PROJECT_ID, key_id: "test-key", sub_account: "test-issuer",
    private_key: privateKey.export({ format: "pem", type: "pkcs8" })
  }), { mode: 0o600 });
  vi.stubGlobal("fetch", post);
  ({ PushManager } = await import("./push.js"));
});

afterEach(() => {
  post.mockReset();
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

test("only a configured host advertises the optional Harmony capability", async () => {
  const { hostCapabilities } = await import("./remote-capabilities.js");
  const { pushManager } = await import("./push.js");
  const { REMOTE_CAPABILITIES } = await import("@myagent/protocol-sdk");
  assert.deepEqual(hostCapabilities(), [...REMOTE_CAPABILITIES, "notifications.harmony-push.v1"]);
  vi.spyOn(pushManager, "harmonyEnabled", "get").mockReturnValue(false);
  assert.deepEqual(hostCapabilities(), REMOTE_CAPABILITIES);
  const store = path.join(home, "unconfigured.json");
  for (const bad of [{}, { ...env, OCIRA_HARMONY_PUSH_PROJECT_ID: "4321" }, { ...env, OCIRA_HARMONY_PUSH_SERVICE_ACCOUNT: "relative" }]) {
    const manager = new PushManager(store, bad);
    assert.equal(manager.harmonyEnabled, false);
    assert.deepEqual(manager.register("paired", { token, platform: "harmony" }), {
      registered: false, reason: "harmony_not_configured"
    });
    assert.equal(fs.existsSync(store), false);
  }
  const configured = new PushManager(store, env);
  assert.ok(configured.register("paired", { token, platform: "harmony" }).registered);
  assert.equal(await new PushManager(store, {}).send("paired", message), false);
  assert.equal(post.mock.calls.length, 0);
});

test("Harmony v3 signs a verifiable PS256 JWT and sends only bounded navigation data, never approval contents", async () => {
  const store = path.join(home, "harmony.json");
  const manager = new PushManager(store, env);
  assert.ok(manager.register("paired", { token, platform: "harmony", projectId: "999", clientName: "test" }).registered);
  const disk = fs.readFileSync(store, "utf8");
  assert.doesNotMatch(disk, /PRIVATE KEY|test-issuer|test-key/);
  if (process.platform !== "win32") assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  post.mockResolvedValueOnce(response("80000000"));
  assert.equal(await new PushManager(store, env).send("paired", message), true);
  assert.equal(post.mock.calls.length, 1);
  const [url, init] = post.mock.calls[0];
  assert.equal(url, "https://push-api.cloud.huawei.com/v3/12345678/messages:send");
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("push-type"), "0");
  assert.equal(headers.get("Content-Type"), "application/json");
  const auth = headers.get("authorization")!;
  assert.match(auth, /^Bearer /);
  const [header, payload, signature] = auth.slice(7).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "PS256", typ: "JWT", kid: "test-key" });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.equal(claims.iss, "test-issuer");
  assert.equal(claims.aud, "https://oauth-login.cloud.huawei.com/oauth2/v3/token");
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(verify("sha256", Buffer.from(header + "." + payload), {
    key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32
  }, Buffer.from(signature, "base64url")));
  const body = String(init?.body);
  assert.doesNotMatch(body, /sensitive/);
  const { payload: { notification }, target } = JSON.parse(body);
  assert.equal(notification.category, "WORK");
  assert.deepEqual(target.token, [token]);
  assert.deepEqual(notification.clickAction, {
    actionType: 0, data: { type: "approval.required", taskId: "task1", approvalId: "approval1" }
  });
  assert.equal(await manager.send("paired", { ...message, data: { type: "unknown" } }), false);
  assert.equal(post.mock.calls.length, 1);
});

test("reject cross-provider tokens, failed registrations and disabled credentials without leaking diagnostics", async () => {
  const manager = new PushManager(path.join(home, "validation.json"), env);
  for (const invalid of [
    { platform: "android", token }, { platform: "ios", token: [] },
    { platform: "harmony", token: expo }, { platform: "harmony", token: "x".repeat(4097) },
    { platform: "other", token: expo }, { platform: "harmony", token: "" }, { token }
  ]) assert.equal(manager.register("paired", invalid).registered, false);
  assert.equal(await manager.send("paired", message), false);
  assert.equal(post.mock.calls.length, 0);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken = new PushManager(path.join(file, "not-a-folder"), env);
  assert.deepEqual(broken.register("paired", { platform: "ios", token: expo }), { registered: false, reason: "storage_failed" });
  assert.equal(broken.tokenOf("paired"), null);
  assert.ok(manager.register("paired", { platform: "harmony", token }).registered);
  post.mockRejectedValueOnce(new Error("do-not-log-" + token));
  assert.equal(await manager.send("paired", message), false);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls), /do-not-log|harmony-token|service-account|test-issuer/);
});

test("Huawei requires success code and HTTP status; permanent failures invalidate only the original token", async () => {
  const manager = new PushManager(path.join(home, "tokens.json"), env);
  manager.register("paired", { token, platform: "harmony" });
  post.mockResolvedValueOnce(response("80200005", 401)).mockResolvedValueOnce(response("80100003"));
  assert.equal(await manager.send("paired", message), false);
  assert.equal(await manager.send("paired", message), false);
  assert.equal(manager.tokenOf("paired"), token);
  post.mockResolvedValueOnce(response("80300007", 400)).mockResolvedValueOnce(response("80300007", 400));
  const inFlight = manager.send("paired", message);
  manager.register("paired", { token: token + "-new", platform: "harmony" });
  assert.equal(await inFlight, false);
  assert.equal(manager.tokenOf("paired"), token + "-new");
  assert.equal(await manager.send("paired", message), false);
  assert.equal(manager.tokenOf("paired"), null);
});

test("iOS and Android stay on Expo; Android receives the local channel ID; unregistered devices are pruned", async () => {
  const manager = new PushManager(path.join(home, "expo.json"), {});
  for (const platform of ["ios", "android"]) {
    const deviceToken = platform === "ios" ? expo : "ExpoPushToken[android]";
    assert.ok(manager.register(platform, { platform, token: deviceToken }).registered);
    post.mockResolvedValueOnce(Response.json({ data: { status: "ok" } }));
    assert.ok(await manager.send(platform, message));
    const [url, init] = post.mock.calls.at(-1)!;
    assert.equal(url, "https://exp.host/--/api/v2/push/send");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.deepEqual(JSON.parse(String(init?.body)), {
      ...message, to: deviceToken, sound: "default",
      ...(platform === "android" ? { channelId: "ocira-tasks" } : {})
    });
  }
  post.mockResolvedValueOnce(Response.json({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }));
  assert.equal(await manager.send("android", message), false);
  assert.equal(manager.tokenOf("android"), null);
  assert.equal(manager.tokenOf("ios"), expo);
  assert.equal(manager.unregister("ios"), true);
  assert.equal(await manager.send("ios", message), false);
});

test("only a definitive temporary provider rejection can be retried; transport loss is ambiguous", async () => {
  const manager = new PushManager(path.join(home, "provider-status.json"), {});
  assert.equal(manager.register("fixture", { platform: "ios", token: expo }).registered, true);
  post.mockRejectedValueOnce(new Error("response lost"));
  assert.equal(await manager.submit("fixture", message), "unknown");
  post.mockResolvedValueOnce(Response.json({ data: { status: "error", details: { error: "MessageRateExceeded" } } }));
  assert.equal(await manager.submit("fixture", message), "transient");
  post.mockResolvedValueOnce(Response.json({ data: { status: "error", details: { error: "DeviceNotRegistered" } } }));
  assert.equal(await manager.submit("fixture", message), "cancelled");
  assert.equal(await manager.submit("fixture", message), "cancelled");
  assert.equal(post.mock.calls.length, 3);
});

test("revoking and re-registering the same token invalidates the original reminder destination", () => {
  const manager = new PushManager(path.join(home, "registration-key.json"), {});
  vi.spyOn(Date, "now").mockReturnValue(1000);
  manager.register("fixture", { platform: "ios", token: expo });
  const key = manager.registrationKey("fixture");
  assert.ok(key);
  manager.unregister("fixture");
  assert.equal(manager.registrationKey("fixture"), undefined);
  manager.register("fixture", { platform: "ios", token: expo });
  assert.notDeepEqual(manager.registrationKey("fixture"), key);
});
