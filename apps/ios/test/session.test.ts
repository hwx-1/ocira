import assert from "node:assert/strict";
import test from "node:test";
import { loadWith } from "../../../packages/mobile-shared/test/native";

const keychain = new Map<string, string>();
const preferences = new Map<string, string>();
const asyncStorage = {
  async getItem(key: string) { return preferences.get(key) ?? null; },
  async setItem(key: string, value: string) { preferences.set(key, value); }
};
const store = {
  async getItemAsync(key: string) { return keychain.get(key) ?? null; },
  async setItemAsync(key: string, value: string) { keychain.set(key, value); },
  async deleteItemAsync(key: string) { keychain.delete(key); }
};
const { CloudApi } = loadWith<typeof import("@/network/cloud-api")>("@/network/cloud-api", {
  "expo-constants": {},
  "react-native": { Platform: { OS: "ios" } },
  "expo/fetch": {},
  "expo-secure-store": store,
  "@react-native-async-storage/async-storage": asyncStorage
});

const session = {
  accessToken: "access", refreshToken: "refresh",
  accessExpiresAt: Date.now() + 900_000, refreshExpiresAt: Date.now() + 86_400_000,
  user: { id: "user1", email: "test@example.org", emailVerified: true, displayName: "Test", createdAt: 1 }
};

test.beforeEach(() => {
  keychain.clear();
  preferences.clear();
});

test("iOS 登录后结束进程，离线冷启动仍恢复原账号，主动退出后不再恢复", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(session));
  const first = new CloudApi();
  await first.loginWithEmailCode(session.user.email, "123456");
  assert.equal(preferences.size, 0);
  const second = new CloudApi();
  await second.hydrate();
  assert.deepEqual(second.getSession(), session);
  assert.equal(fetch.mock.callCount(), 1);
  await second.logout();
  const third = new CloudApi();
  await third.hydrate();
  assert.equal(third.getSession(), null);
});

test("iOS 钥匙串暂时不可读时不能判定为未登录", async t => {
  keychain.set("myagent.cloud-session", JSON.stringify(session));
  const read = t.mock.method(store, "getItemAsync");
  read.mock.mockImplementationOnce(async () => { throw new Error("Keychain unavailable"); });
  const api = new CloudApi();
  await api.hydrate();
  assert.deepEqual(api.getSession(), session);
});

test("iOS 连续读取失败保留凭据，解锁后重试恢复", async t => {
  keychain.set("myagent.cloud-session", JSON.stringify(session));
  const read = t.mock.method(store, "getItemAsync", async () => { throw new Error("locked"); });
  const api = new CloudApi();
  await assert.rejects(api.hydrate(), /locked/);
  assert.equal(keychain.size, 1);
  read.mock.restore();
  await api.hydrate();
  assert.deepEqual(api.getSession(), session);
});

test("iOS 网关偏好读取出错时重试，不能把原账号恢复到默认网关", async t => {
  keychain.set("myagent.cloud-session", JSON.stringify(session));
  preferences.set("myagent.pref.server-url", JSON.stringify("https://gateway.example.org"));
  const read = t.mock.method(asyncStorage, "getItem");
  read.mock.mockImplementationOnce(async () => { throw new Error("temporarily unavailable"); });
  const api = new CloudApi();
  await api.hydrate();
  assert.equal(api.getServerUrl(), "https://gateway.example.org");
  assert.deepEqual(api.getSession(), session);
});

test("iOS 续期后只用新凭据恢复，服务端撤销会话后保持退出", async t => {
  const stale = { ...session, accessExpiresAt: 0, refreshToken: "old" };
  keychain.set("myagent.cloud-session", JSON.stringify(stale));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(session));
  const first = new CloudApi();
  await first.hydrate();
  assert.equal(await first.validAccessToken(), session.accessToken);
  const second = new CloudApi();
  await second.hydrate();
  assert.deepEqual(second.getSession(), session);
  fetch.mock.mockImplementation(async url => {
    const error = String(url).endsWith("/refresh") ? { code: -33009, message: "已撤销" } : { code: -33006 };
    return Response.json({ error }, { status: 401 });
  });
  await assert.rejects(second.me(), /已撤销/);
  assert.equal(second.getSession(), null);
  const third = new CloudApi();
  await third.hydrate();
  assert.equal(third.getSession(), null);
});
