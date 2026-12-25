import type Database from "better-sqlite3";

export function createAuthRepository(db: Database.Database) {
  function getAuthCredential(): { password_hash: string; salt: string } | undefined {
    return db
      .prepare("SELECT password_hash, salt FROM auth_credential WHERE id = 1")
      .get() as { password_hash: string; salt: string } | undefined;
  }

  function setAuthCredential(passwordHash: string, salt: string) {
    const now = Date.now();
    db
      .prepare(
        `INSERT INTO auth_credential (id, password_hash, salt, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           password_hash = excluded.password_hash,
           salt = excluded.salt,
           updated_at = excluded.updated_at`
      )
      .run(passwordHash, salt, now, now);
  }

  function createAuthSession(row: { tokenHash: string; deviceName: string; expiresAt: number }) {
    const now = Date.now();
    db
      .prepare(
        "INSERT INTO auth_sessions (token_hash, device_name, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(row.tokenHash, row.deviceName, now, row.expiresAt, now);
  }

  function getAuthSession(tokenHash: string): { device_name: string; expires_at: number } | undefined {
    return db
      .prepare("SELECT device_name, expires_at FROM auth_sessions WHERE token_hash = ?")
      .get(tokenHash) as { device_name: string; expires_at: number } | undefined;
  }

  function touchAuthSession(tokenHash: string) {
    db.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?").run(Date.now(), tokenHash);
  }

  function deleteAuthSession(tokenHash: string): number {
    return db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash).changes;
  }

  function deleteAllAuthSessions(): number {
    return db.prepare("DELETE FROM auth_sessions").run().changes;
  }

  function pruneExpiredAuthSessions(): number {
    return db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now()).changes;
  }

  return {
    getAuthCredential, setAuthCredential, createAuthSession, getAuthSession, touchAuthSession,
    deleteAuthSession, deleteAllAuthSessions, pruneExpiredAuthSessions
  };
}
