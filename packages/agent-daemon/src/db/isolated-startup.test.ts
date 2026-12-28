import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));

it("imports an isolated database without creating or migrating the profile, and respects its running engine", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-database-import-"));
  try {
    const file = path.join(home, "agent-daemon.db");
    const url = pathToFileURL(path.join(root, "src/db/sqlite.ts")).href;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import fs from "node:fs";
      import assert from "node:assert/strict";
      import path from "node:path";
      const lock = path.join(process.env.MYAGENT_HOME, "engine.lock");
      const { DaemonDatabase, daemonDb } = await import(${JSON.stringify(url)});
      const db = new DaemonDatabase(":memory:");
      assert.equal(db.memory.count(), 0);
      db.close();
      assert.equal(fs.existsSync(process.env.DAEMON_DB_PATH), false);
      fs.writeFileSync(lock, String(process.ppid));
      assert.throws(() => daemonDb.db, /ENGINE_LOCKED/);
      assert.equal(fs.existsSync(process.env.DAEMON_DB_PATH), false);
      fs.writeFileSync(lock, String(process.pid));
      assert.equal(daemonDb.memory.count(), 0);
      assert.equal(fs.existsSync(process.env.DAEMON_DB_PATH), true);
      assert.equal(daemonDb.db, daemonDb.db);
      assert.ok(Object.hasOwn(daemonDb, "listMemories"));
      daemonDb.close();
    `], {
      cwd: root,
      env: { ...process.env, MYAGENT_HOME: home, DAEMON_DB_PATH: file, EXPERTS_DIR: path.join(home, "experts") },
      timeout: 30_000, encoding: "utf8"
    });
    expect(child.status, child.stderr).toBe(0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 35_000);

it("requires a bootstrap lock before any accidental access to an implicit profile", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-unlocked-profile-"));
  const url = pathToFileURL(path.join(root, "src/db/sqlite.ts")).href;
  try {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import assert from "node:assert/strict";
      const home = process.env.HOME;
      assert.equal(os.homedir(), home);
      process.chdir(home);
      const dbFile = path.join(home, ".myagent", "agent-daemon.db");
      const { daemonDb, DaemonDatabase } = await import(${JSON.stringify(url)});
      assert.throws(() => daemonDb.memory, /ENGINE_LOCK/);
      assert.throws(() => new DaemonDatabase(dbFile), /ENGINE_LOCK/);
      assert.equal(fs.existsSync(dbFile), false);
      fs.writeFileSync(path.join(home, ".myagent", "engine.lock"), String(process.pid));
      assert.equal(daemonDb.memory.count(), 0);
      daemonDb.close();
    `], {
      cwd: root,
      env: { ...process.env, VITEST: undefined, HOME: fakeHome, USERPROFILE: fakeHome,
        MYAGENT_HOME: undefined, DAEMON_DB_PATH: undefined, EXPERTS_DIR: path.join(fakeHome, "experts") },
      timeout: 30_000, encoding: "utf8"
    });
    expect(child.status, child.stderr).toBe(0);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}, 35_000);
