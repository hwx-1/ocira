import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { expect, test } from "vitest";
import { windowsTestHome } from "../testing/windows-environment.js";

test("stdio sidecar refuses unknown ownership, and a contender cannot affect a live engine", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ocira-lock-smoke-"));
  const profile = path.join(home, "profile");
  mkdirSync(profile);
  const lock = path.join(profile, "engine.lock");
  const children: ReturnType<typeof spawn>[] = [];
  const start = () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { ...windowsTestHome(home), PATH: process.env.PATH, HOME: home, MYAGENT_HOME: profile, DAEMON_DB_PATH: path.join(profile, "daemon.db"),
        MYAGENT_TRANSPORT: "stdio", BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0" }, stdio: ["pipe", "pipe", "pipe"]
    });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", data => { stderr = (stderr + String(data)).slice(-2400); });
    const iterator = readline.createInterface({ input: child.stdout!, signal: AbortSignal.timeout(18000) })[Symbol.asyncIterator]();
    const exit = once(child, "exit");
    return { child, exit, stderr: () => stderr, async ping(id: number) {
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "system.ping", id }) + "\n");
      for (;;) {
        const { value, done } = await iterator.next();
        if (done) throw new Error("sidecar did not reply: " + stderr);
        const json = JSON.parse(value);
        if (json.id === id) return json.result;
      }
    } };
  };
  try {
    writeFileSync(lock, "unknown legacy data");
    const unknown = start();
    expect((await unknown.exit)[0]).not.toBe(0);
    expect(unknown.stderr()).toContain("ENGINE_LOCKED");
    expect(readFileSync(lock, "utf8")).toBe("unknown legacy data");

    rmSync(lock);
    const owned = start();
    expect(await owned.ping(1)).toMatchObject({ status: "alive" });
    const contender = start();
    expect((await contender.exit)[0]).not.toBe(0);
    expect(contender.stderr()).toContain("ENGINE_LOCKED");
    expect(readFileSync(lock, "utf8")).toBe(String(owned.child.pid));
    expect(await owned.ping(2)).toMatchObject({ status: "alive" });
    owned.child.stdin!.end();
    expect((await owned.exit)[0]).toBe(0);

    const fresh = start();
    expect(await fresh.ping(3)).toMatchObject({ status: "alive" });
    fresh.child.stdin!.end();
    expect((await fresh.exit)[0]).toBe(0);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }));
    rmSync(home, { recursive: true, force: true });
  }
}, 24000);
