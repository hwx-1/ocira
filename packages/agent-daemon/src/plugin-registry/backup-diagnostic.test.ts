import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startupPhase } from "../system/startup-diagnostic.js";
import { assertPrivatePaths } from "../testing/private-permissions.js";
import { windowsTestHome } from "../testing/windows-environment.js";
import { createPluginMigrationBackup } from "./backup.js";

const daemonRoot = fileURLToPath(new URL("../../", import.meta.url));
const marker = "PRIVATE-SETTINGS-DO-NOT-LOG";
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function snapshot(dir: string) {
  return fs.readdirSync(dir).sort().map(name => [name, hash(path.join(dir, name))]);
}

let home: string, dbPath: string, settings: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-private-profile-"));
  dbPath = path.join(home, "agent-daemon.db");
  settings = path.join(home, "settings.json");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE legacy(id TEXT PRIMARY KEY); INSERT INTO legacy VALUES ('existing');");
  db.close();
  fs.writeFileSync(settings, JSON.stringify({ marker }));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

function run(script: string, stage?: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: daemonRoot, encoding: "utf8", timeout: 20_000,
    env: {
      PATH: process.env.PATH, HOME: home, ...windowsTestHome(home), MYAGENT_HOME: home,
      DAEMON_DB_PATH: dbPath, EXPERTS_DIR: path.join(home, "experts"), MYAGENT_TRANSPORT: "stdio",
      BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0", GROUP_BOARD_AUTO: "0", TEST_FAULT: stage
    }
  });
}

// Only this fresh process sees a fake system tool and a synthetic Windows
// platform. No testing branch, environment switch or SID is shipped in the writer.
const inject = `
  import cp from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  import path from "node:path";
  import fs from "node:fs";
  import { createPluginMigrationBackup } from "./src/plugin-registry/backup.ts";
  import { setStartupTracing } from "./src/system/startup-diagnostic.ts";
  const home = process.env.MYAGENT_HOME;
  const sid = "S-1-5-21-11-222-333-44";
  const user = "PRIVATE_ACCOUNT";
  const previous = process.platform;
  const commands = [];
  cp.execFileSync = (exe, args, options) => {
    if (options.timeout !== 10000 || options.stdio !== "pipe" || options.shell) process.exit(60);
    const stage = exe.endsWith("whoami.exe") ? "identity"
      : args[0] === path.join(home, "settings.json") ? "settings_source"
      : path.basename(args[0]) === "settings.json" ? "settings_copy"
      : path.basename(args[0]) === "agent-daemon.db" ? "database"
      : path.basename(args[0]) === "backup.json" ? "manifest" : "directory";
    commands.push(stage);
    if (stage === process.env.TEST_FAULT) {
      const raw = [home, user, sid, ...args, fs.readFileSync(path.join(home, "settings.json"), "utf8")].join(" ");
      throw Object.assign(new Error(raw), {
        stdout: raw, stderr: raw, ...({
          identity: { code: "ENOENT" }, directory: { code: "EPERM" }, database: { status: 5 },
          settings_source: { code: "EACCES" }, settings_copy: { code: "ETIMEDOUT" },
          manifest: { code: "PRIVATE_ACCOUNT" }
        })[stage]
      });
    }
    return stage === "identity" ? '"' + user + '","' + sid + '"' : "";
  };
  syncBuiltinESMExports();
  process.env.SystemRoot = home;
  setStartupTracing(true);
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    createPluginMigrationBackup({ homeDir: home, dbPath: process.env.DAEMON_DB_PATH, now: () => 2000 });
    process.exitCode = 61;
  } catch (error) {
    process.stdout.write(JSON.stringify({ error, message: String(error), commands }));
    process.exitCode = 73;
  } finally { Object.defineProperty(process, "platform", { value: previous }); }
`;

describe("pre-migration backup startup diagnostics", () => {
  const stages = [
    ["identity", "spawn", "missing"], ["directory", "spawn", "access_denied"],
    ["database", "nonzero", "unknown"], ["settings_source", "spawn", "access_denied"],
    ["settings_copy", "timeout", "timeout"], ["manifest", "unknown", "unknown"]
  ] as const;
  it.each(stages)("isolates %s, keeps original and old backup, retries at identical timestamp", (stage, category, system) => {
    const first = createPluginMigrationBackup({ homeDir: home, dbPath, now: () => 1000 })!;
    const original = [hash(dbPath), hash(settings)], old = snapshot(first.directory);
    const result = run(inject, stage);
    expect(result.status, result.stderr).toBe(73);
    const output = result.stdout + result.stderr;
    for (const secret of [home, path.basename(home), "S-1-", "PRIVATE_ACCOUNT", marker, "/grant:r", "settings.json", "System32"]) {
      expect(output).not.toContain(secret);
    }
    const parsed = JSON.parse(result.stdout);
    expect(parsed.commands).toEqual(stages.slice(0, stages.findIndex(x => x[0] === stage) + 1).map(x => x[0]));
    expect(parsed.error.diagnostic).toEqual({
      stage: "backup." + stage, tool: stage === "identity" ? "whoami" : "icacls",
      category, system, phase: "failed", elapsedMs: expect.any(Number), ...(stage === "database" && { exitStatus: 5 })
    });
    const trace = result.stderr.trim().split(/\r?\n/).map(line => JSON.parse(line.slice("OCIRA_STARTUP ".length)));
    expect(trace.filter(record => record.phase === "failed")).toEqual([parsed.error.diagnostic]);
    expect(trace.at(-1)).toMatchObject({ stage: "backup.cleanup", phase: "ok" });
    expect(fs.readdirSync(path.join(home, "backups"))).toEqual([path.basename(first.directory)]);
    expect([hash(dbPath), hash(settings)]).toEqual(original);
    expect(snapshot(first.directory)).toEqual(old);
    const retry = createPluginMigrationBackup({ homeDir: home, dbPath, now: () => 2000 })!;
    const copy = new Database(retry.databasePath, { readonly: true });
    try { expect(copy.prepare("SELECT id FROM legacy").get()).toEqual({ id: "existing" }); }
    finally { copy.close(); }
    expect(hash(retry.settingsPath!)).toBe(original[1]);
    expect(snapshot(first.directory)).toEqual(old);
    assertPrivatePaths([settings, first.databasePath, first.settingsPath!, first.manifestPath,
      retry.databasePath, retry.settingsPath!, retry.manifestPath], [first.directory, retry.directory]);
  }, 45_000);

  it("real entry aborts before schema or journal change and does not leak paths or leave a stale lock", () => {
    const previous = [hash(dbPath), hash(settings)];
    fs.writeFileSync(path.join(home, "backups"), marker);
    const result = run('await import("./src/index.ts")');
    expect(result.status, result.stderr).toBe(73);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('"stage":"backup.directory_create"');
    expect(result.stderr).toContain('"phase":"failed"');
    expect(result.stderr).not.toContain('"stage":"startup.recovery"');
    expect(result.stderr).not.toContain(path.basename(home));
    expect(result.stderr).not.toContain(marker);
    expect([hash(dbPath), hash(settings)]).toEqual(previous);
    expect(fs.readFileSync(path.join(home, "backups"), "utf8")).toBe(marker);
    expect(fs.existsSync(path.join(home, "engine.lock"))).toBe(false);
    const original = new Database(dbPath, { readonly: true });
    try {
      expect(original.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "legacy" }]);
      expect(original.prepare("SELECT id FROM legacy").get()).toEqual({ id: "existing" });
    } finally { original.close(); }
  }, 25_000);

  it("does not infer timeout or access denial from status, prose, or signal", () => {
    expect(startupPhase("backup.settings_copy", "icacls").fail({
      message: "timeout denied", signal: "SIGTERM", status: null, code: "UNRECOGNIZED"
    }).diagnostic).toMatchObject({ category: "unknown", system: "unknown" });
  });
});
