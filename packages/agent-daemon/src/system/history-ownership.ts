import { normalizeRelay } from "./cloud-session.js";

type Dictionary = Record<string, unknown>;

function dictionary(value: unknown): Dictionary {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid history map");
  return value as Dictionary;
}

function key(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value in Object.prototype) throw new Error("invalid history key");
}

function count(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error("invalid history counter");
}

/** Ownership is authoritative, not a disposable cache. Never repair a corrupt
 * account boundary by turning it into an empty, claimable history. The v1
 * format predates relay binding, journal revisions and attachment caches. */
export function validateHistoryOwnership(input: unknown): Dictionary {
  const root = dictionary(input);
  const id = root.installationId;
  if (root.version !== 1 || typeof id !== "string" || id.trim().length < 8 || id.length > 128) {
    throw new Error("invalid history installation");
  }
  const owners = dictionary(root.owners);
  const accounts = dictionary(root.accounts);
  function accountRef(value: unknown) {
    key(value);
    if (!Object.hasOwn(accounts, value)) throw new Error("missing history account");
  }
  for (const previous of [root.lastUserId, root.lastDeactivatedUserId]) {
    if (previous !== null) accountRef(previous);
  }
  const kinds = ["conversations", "tasks"] as const;
  for (const kind of kinds) {
    for (const [localId, owner] of Object.entries(dictionary(owners[kind]))) {
      key(localId);
      accountRef(owner);
    }
  }
  for (const [owner, value] of Object.entries(accounts)) {
    key(owner);
    const account = dictionary(value);
    count(account.activatedAt);
    if (account.historyRevision !== undefined) count(account.historyRevision);
    if (account.relay !== undefined &&
        (typeof account.relay !== "string" || normalizeRelay(account.relay) !== account.relay)) {
      throw new Error("invalid history relay");
    }
    const tombstones = dictionary(account.tombstones);
    for (const kind of kinds) {
      const map = dictionary(owners[kind]);
      const checkOwner = (localId: string) => {
        key(localId);
        if (map[localId] !== owner) throw new Error("inconsistent history ownership");
      };
      for (const [localId, cursor] of Object.entries(dictionary(account[kind]))) {
        checkOwner(localId);
        const row = dictionary(cursor);
        count(kind === "tasks" ? row.eventSeq : row.messageMaxId);
      }
      for (const [localId, marker] of Object.entries(dictionary(tombstones[kind]))) {
        checkOwner(localId);
        const entry = dictionary(marker);
        count(entry.deletedAt);
        if (entry.ackedAt !== null) count(entry.ackedAt);
      }
    }
  }
  return root;
}
