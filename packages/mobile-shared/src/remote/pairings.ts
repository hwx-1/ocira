import { Platform } from "react-native";
import { sha256 } from "@noble/hashes/sha2.js";
import { toBase64Url, utf8Encode } from "../lib/bytes";
import { prefs, secure } from "../lib/storage";
import type { RemotePairingRecord } from "../lib/types";

/** Keep index / item keys stable across upgrades. Account IDs belong only in
 * encrypted item data, never in ordinary preferences or the remote payload. */
const INDEX_KEY = "myagent.pairing-index";
const ITEM_PREFIX = "myagent.pairing.";
const ACTIVE_PREF = "remote-active-pairing";
export const retainPairingsOnLogout = Platform.OS === "ios";
const storageOptions = { throwOnError: retainPairingsOnLogout };
type StoredPairing = RemotePairingRecord & { ownerId?: string };
export type PairingIdentity = { userId: string; gateway: string };
export type PairingProof = { id: string; hostId: string; pairedAt: number | null; revoked: boolean };

function activeKey(owner: PairingIdentity): string {
  if (!retainPairingsOnLogout) return ACTIVE_PREF;
  const scope = JSON.stringify([owner.gateway, owner.userId]);
  return ACTIVE_PREF + "." + toBase64Url(sha256(utf8Encode(scope)));
}

export function rememberPairing(owner: PairingIdentity, id: string): Promise<void> {
  return prefs.set(activeKey(owner), id);
}

export async function preferredPairing(owner: PairingIdentity, records: RemotePairingRecord[], current: () => boolean) {
  const key = activeKey(owner);
  const saved = await prefs.get<string | null>(key, null, storageOptions);
  // An empty string means the user explicitly disconnected. Only migrate a
  // legacy selection after checking it against this account's own devices.
  const legacy = saved === null && retainPairingsOnLogout;
  const id = legacy ? await prefs.get(ACTIVE_PREF, "", storageOptions) : saved;
  const found = records.find(record => record.pairingId === id);
  if (legacy && found && current()) await prefs.set(key, found.pairingId);
  return found;
}

function itemKey(pairingId: string): string {
  return ITEM_PREFIX + pairingId.replace(/[^A-Za-z0-9._-]/g, "_");
}

async function readIndex(): Promise<string[]> {
  const raw = await secure.get(INDEX_KEY, storageOptions);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((id): id is string => typeof id === "string");
      if (!retainPairingsOnLogout || ids.length === parsed.length) return ids;
    }
  } catch { /* A malformed index must not be replaced with an empty list on iOS. */ }
  if (retainPairingsOnLogout) throw new Error("无法读取配对列表，已保留原有记录，请重试。");
  return [];
}

async function readRecord(id: string): Promise<StoredPairing | null> {
  const raw = await secure.get(itemKey(id), storageOptions);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredPairing;
    return parsed?.pairingId === id ? parsed : null;
  } catch {
    return null;
  }
}

async function writeIndex(ids: string[]): Promise<void> {
  await secure.set(INDEX_KEY, JSON.stringify(ids));
}

// A logout racing a new pairing must finish its own writes first. Network
// calls deliberately stay outside the queue so a slow relay can't block logout.
let pending = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const result = pending.then(fn);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

export async function loadPairings(
  owner: PairingIdentity, verify: () => Promise<PairingProof[]>, current: () => boolean
): Promise<{ records: RemotePairingRecord[]; unverified: boolean }> {
  const stored = await serialize(async () => Promise.all((await readIndex()).map(readRecord)));
  const candidates = stored.filter((r): r is StoredPairing =>
    !!r && r.relay === owner.gateway && (r.ownerId === undefined || r.ownerId === owner.userId));
  let proofs: PairingProof[] = [];
  if (current() && candidates.some(r => r.ownerId === undefined)) {
    try { proofs = await verify(); }
    catch { /* Keep legacy credentials encrypted and unclaimed until retry. */ }
  }
  const records: RemotePairingRecord[] = [];
  let unverified = false;
  for (const { ownerId, ...record } of candidates) {
    if (!current()) break;
    if (ownerId === undefined) {
      const verified = proofs.some(p => p.id === record.pairingId && p.revoked === false &&
        typeof p.pairedAt === "number" && (!record.hostId || p.hostId === record.hostId));
      if (!verified) { unverified = true; continue; }
      const migrated = await serialize(async () => {
        const saved = await readRecord(record.pairingId);
        if (!current() || !saved || saved.ownerId !== undefined || saved.clientToken !== record.clientToken) return false;
        await secure.set(itemKey(record.pairingId), JSON.stringify({ ...saved, ownerId: owner.userId }));
        return true;
      });
      if (!migrated) continue;
    }
    records.push(record);
  }
  return { records, unverified };
}

export function savePairing(record: RemotePairingRecord, owner: PairingIdentity): Promise<void> {
  return serialize(async () => {
    if (record.relay !== owner.gateway) throw new Error("配对服务器已变更，请重新配对");
    const index = await readIndex();
    const next = [record.pairingId, ...index.filter(id => id !== record.pairingId)];
    if (retainPairingsOnLogout) {
      const existing = await secure.get(itemKey(record.pairingId), storageOptions);
      if (existing !== null) {
        throw new Error("配对标识已被占用，已保留原设备。请重新生成配对码。");
      }
      // A missing item is safely skipped on load. Never strand a newly
      // written credential by terminating before its index entry is saved.
      await writeIndex(next);
    }
    await secure.set(itemKey(record.pairingId), JSON.stringify({ ...record, ownerId: owner.userId }));
    if (!retainPairingsOnLogout) await writeIndex(next);
  });
}

export async function leavePairingAccount(owner: PairingIdentity): Promise<void> {
  if (retainPairingsOnLogout) return;
  await Promise.all([removePairings(owner), rememberPairing(owner, "")]);
}

export function forgetPairing(owner: PairingIdentity, pairingId: string): Promise<void> {
  if (!pairingId) throw new Error("请选择要移除的设备");
  return removePairings(owner, pairingId);
}

/** Only clear verified credentials for this account. Keep unclaimed legacy
 * records private and available for their actual owner's migration. */
function removePairings(owner: PairingIdentity, pairingId?: string): Promise<void> {
  return serialize(async () => {
    const retained: string[] = [];
    for (const id of await readIndex()) {
      const saved = await readRecord(id);
      if (saved?.relay === owner.gateway && (!pairingId || pairingId === id) &&
          saved.ownerId === owner.userId) {
        await secure.remove(itemKey(id), storageOptions);
      } else retained.push(id);
    }
    await writeIndex(retained);
  });
}
