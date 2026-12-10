import { secure } from "./storage";
import type { RemotePairingRecord } from "./types";

/**
 * 远控配对落盘：clientToken 与端到端密钥都属于敏感凭证，全部进 Keychain。
 * 每条配对单独一个条目（SecureStore 单值有长度上限），索引单独存一份 id 列表。
 */

const INDEX_KEY = "myagent.pairing-index";
const ITEM_PREFIX = "myagent.pairing.";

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

async function writeIndex(ids: string[]): Promise<void> {
  await secure.set(INDEX_KEY, JSON.stringify(ids));
}

export async function loadPairings(): Promise<RemotePairingRecord[]> {
  const index = await readIndex();
  const records = await Promise.all(
    index.map(async (id) => {
      const raw = await secure.get(itemKey(id));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as RemotePairingRecord;
        return parsed && typeof parsed.pairingId === "string" ? parsed : null;
      } catch {
        return null;
      }
    })
  );
  return records.filter((record): record is RemotePairingRecord => record !== null);
}

export async function savePairing(record: RemotePairingRecord): Promise<void> {
  await secure.set(itemKey(record.pairingId), JSON.stringify(record));
  const index = await readIndex();
  await writeIndex([record.pairingId, ...index.filter((id) => id !== record.pairingId)]);
}

export async function removePairing(pairingId: string): Promise<void> {
  await secure.remove(itemKey(pairingId));
  const index = await readIndex();
  await writeIndex(index.filter((id) => id !== pairingId));
}
