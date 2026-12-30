import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { PairingProof } from "../pairings";
import type { RemotePairingRecord } from "../../lib/types";

const native = createRequire(import.meta.url);
const indexKey = "myagent.pairing-index";
const itemKey = (id: string) => "myagent.pairing." + id;
const owner = { userId: "alpha", gateway: "https://one.invalid" };
const other = { userId: "beta", gateway: owner.gateway };
const here = () => true;
const proof = { id: "legacy", hostId: "host1", pairedAt: 12, revoked: false };
const device = (pairingId: string): RemotePairingRecord => ({
  pairingId, hostId: "host1", relay: owner.gateway, clientToken: "mock-" + pairingId,
  hostName: "模拟桌面", platform: "macos", pairedAt: 12
});

function fixture(legacy?: RemotePairingRecord, os = "android") {
  const data = new Map<string, string>();
  const preferences = new Map<string, string>();
  const prefs = {
    async get(key: string, fallback: string | null) { return preferences.get(key) ?? fallback; },
    async set(key: string, value: string) { preferences.set(key, value); }
  };
  if (legacy) {
    data.set(indexKey, JSON.stringify([legacy.pairingId]));
    data.set(itemKey(legacy.pairingId), JSON.stringify(legacy));
  }
  const secure = {
    async get(key: string) { return data.get(key) ?? null; },
    async set(key: string, value: string) { data.set(key, value); },
    async remove(key: string) { data.delete(key); }
  };
  const key = native.resolve("../../lib/storage.ts");
  const rn = native.resolve("react-native");
  const subject = native.resolve("../pairings.ts");
  const keys = [key, subject, rn];
  const original = keys.map(k => native.cache[k]);
  try {
    native.cache[key] = { id: key, filename: key, loaded: true, exports: { secure, prefs } } as NodeModule;
    native.cache[rn] = { id: rn, filename: rn, loaded: true, exports: { Platform: { OS: os } } } as NodeModule;
    delete native.cache[subject];
    return { data, preferences, secure, ...native(subject) as typeof import("../pairings") };
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) native.cache[k] = original[i]; else delete native.cache[k];
    });
  }
}

test("配对按账号和服务器隔离，退出只删除已确认归属的密钥，索引并发更新不互相覆盖", async () => {
  const f = fixture(device("legacy"));
  await Promise.all([f.savePairing(device("mine"), owner), f.savePairing(device("theirs"), other)]);
  const empty = async () => [];
  const first = await f.loadPairings(owner, empty, here);
  assert.deepEqual(first.records, [device("mine")]);
  assert.equal(first.unverified, true);
  const different = { ...owner, gateway: "https://two.invalid" };
  assert.deepEqual(await f.loadPairings(different, empty, here), { records: [], unverified: false });
  await assert.rejects(f.savePairing(device("wrong"), different), /服务器已变更/);
  await Promise.all([f.leavePairingAccount(owner), f.savePairing(device("new"), other)]);
  assert.deepEqual((await f.loadPairings(other, empty, here)).records, [device("new"), device("theirs")]);
  assert.equal(f.data.has(itemKey("mine")), false);
  assert.equal(f.data.has(itemKey("legacy")), true);
});

test("老版本配对：无网、撤销、异主机或未完成都不认领；验证成功后继续离线可用", async () => {
  const legacy = device("legacy");
  const f = fixture(legacy);
  for (const verify of [
    async () => { throw new Error("断网"); }, async () => [{ ...proof, revoked: true }],
    async () => [{ ...proof, hostId: "different" }], async () => [{ ...proof, pairedAt: null }]
  ]) {
    assert.deepEqual(await f.loadPairings(other, verify, here), { records: [], unverified: true });
    assert.deepEqual(JSON.parse(f.data.get(itemKey("legacy"))!), legacy);
  }
  assert.deepEqual(await f.loadPairings(owner, async () => [proof], here), { records: [legacy], unverified: false });
  let calls = 0;
  const offline = async () => { calls++; return []; };
  assert.deepEqual((await f.loadPairings(owner, offline, here)).records, [legacy]);
  assert.deepEqual((await f.loadPairings(other, offline, here)).records, []);
  assert.equal(calls, 0);
});

test("切换账号时旧验证结果晚到不写入；验证等待期间不阻塞登录登出", async () => {
  const f = fixture(device("legacy"));
  let active = true;
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  let finish!: (proofs: PairingProof[]) => void;
  const result = f.loadPairings(owner, () => new Promise(resolve => {
    finish = resolve;
    ready();
  }), () => active);
  await waiting;
  active = false;
  await f.leavePairingAccount(owner);
  await f.savePairing(device("beta"), other);
  finish([proof]);
  assert.deepEqual((await result).records, []);
  assert.deepEqual(JSON.parse(f.data.get(itemKey("legacy"))!), device("legacy"));
});

test("iOS 退出、换账号和切换网关保留各自的配对与自动连接选择，移除只影响指定设备", async () => {
  const f = fixture(undefined, "ios");
  const different = { ...owner, gateway: "https://two.invalid" };
  const users = [owner, other, different];
  const devices = users.map((user, i) => ({ ...device("pair" + i), relay: user.gateway }));
  const offline = async () => { throw new Error("离线"); };
  for (const [i, user] of users.entries()) {
    await f.savePairing(devices[i], user);
    await f.rememberPairing(user, devices[i].pairingId);
    await f.leavePairingAccount(user);
  }
  assert.equal(f.preferences.size, 3);
  assert.doesNotMatch(JSON.stringify([...f.preferences]), /alpha|beta|invalid|mock-/);
  for (const [i, user] of users.entries()) {
    const { records } = await f.loadPairings(user, offline, here);
    assert.deepEqual(records, [devices[i]]);
    assert.deepEqual(await f.preferredPairing(user, records, here), devices[i]);
  }
  await f.forgetPairing(other, "pair0");
  assert.ok(f.data.has(itemKey("pair0")));
  await f.forgetPairing(owner, "pair0");
  assert.equal(f.data.has(itemKey("pair0")), false);
  assert.deepEqual((await f.loadPairings(owner, offline, here)).records, []);
  assert.deepEqual((await f.loadPairings(other, offline, here)).records, [devices[1]]);
});

test("iOS 升级沿用已验证设备，主动断开后重登不自动连接", async () => {
  const f = fixture(device("legacy"), "ios");
  f.preferences.set("remote-active-pairing", "legacy");
  const { records } = await f.loadPairings(owner, async () => [proof], here);
  assert.deepEqual(await f.preferredPairing(owner, records, here), device("legacy"));
  f.preferences.delete("remote-active-pairing");
  assert.deepEqual(await f.preferredPairing(owner, records, here), device("legacy"));
  await f.rememberPairing(owner, "");
  await f.leavePairingAccount(owner);
  f.preferences.set("remote-active-pairing", "legacy");
  assert.equal(await f.preferredPairing(owner, records, here), undefined);
  assert.deepEqual((await f.loadPairings(owner, async () => [], here)).records, records);
});

test("iOS 钥匙串读取异常、索引损坏和重复 ID 都不能覆盖已有设备", async t => {
  const f = fixture(undefined, "ios");
  await f.savePairing(device("mine"), owner);
  const original = new Map(f.data);
  const read = t.mock.method(f.secure, "get");
  read.mock.mockImplementationOnce(async () => { throw new Error("locked"); });
  await assert.rejects(f.savePairing(device("new"), owner), /locked/);
  await assert.rejects(f.savePairing(device("mine"), other), /占用/);
  assert.deepEqual(f.data, original);
  f.data.set(indexKey, "broken");
  await assert.rejects(f.savePairing(device("new"), owner), /配对列表/);
  assert.equal(f.data.get(indexKey), "broken");
  assert.equal(f.data.get(itemKey("mine")), original.get(itemKey("mine")));
});
