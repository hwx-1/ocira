import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";

// macOS normally places TMPDIR under /private/var, which the desktop file
// APIs intentionally reject. Use a canonical, non-system path for fixtures.
// Keep an explicitly selected test directory outside that tree intact.
if (process.platform === "darwin" && fs.realpathSync(os.tmpdir()).startsWith("/private/var/")) {
  process.env.TMPDIR = "/private/tmp";
}

// Must run before static imports create the daemon's SQLite singleton.
// Don't create directories for skipped suites. Daemon imports create their own data root.
const home = path.join(fs.realpathSync(os.tmpdir()), "ocira-vitest-" + randomUUID());
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.DAEMON_DB_PATH;
delete process.env.MYAGENT_HOME;
delete process.env.EXPERTS_DIR;

beforeAll(() => { fs.mkdirSync(home, { recursive: true }); });
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
