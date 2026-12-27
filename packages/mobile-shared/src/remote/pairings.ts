import { secure } from "../lib/storage";
import type { RemotePairingRecord } from "../lib/types";

/** Keep index / item keys stable across upgrades. Account IDs belong only in
 * encrypted item data, never in ordinary preferences or the remote payload. */
const INDEX_KEY = "myagent.pairing-index";
const ITEM_PREFIX = "myagent.pairing.";
type StoredPairing = RemotePairingRecord & { ownerId?: string };
export type PairingIdentity = { userId: string; gateway: string };
export type PairingProof = { id: string; hostId: string; pairedAt: number | null; revoked: boolean };

function itemKey(pairingId: string): string {
  return ITEM_PREFIX + pairingId.replace(/[^A-Za-z0-9._-]/g, "_");
}

async function readIndex(): Promise<string[]> {
  const raw = await secure.get(INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

async function readRecord(id: string): Promise<StoredPairing | null> {
  const raw = await secure.get(itemKey(id));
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
    await secure.set(itemKey(record.pairingId), JSON.stringify({ ...record, ownerId: owner.userId }));
    const index = await readIndex();
    await writeIndex([record.pairingId, ...index.filter(id => id !== record.pairingId)]);
  });
}

/** Only clear verified credentials for this account. Keep unclaimed legacy
 * records private and available for their actual owner's migration. */
export function removePairings(owner: PairingIdentity, pairingId?: string): Promise<void> {
  return serialize(async () => {
    const retained: string[] = [];
    for (const id of await readIndex()) {
      const saved = await readRecord(id);
      if (saved?.relay === owner.gateway && (!pairingId || pairingId === id) &&
          saved.ownerId === owner.userId) {
        await secure.remove(itemKey(id));
      } else retained.push(id);
    }
    await writeIndex(retained);
  });
}
