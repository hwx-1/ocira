import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { DelegatedTaskDetail } from "@myagent/protocol-sdk";
import { windowsTestHome } from "../testing/windows-environment.js";

it("reads only the requested delegated record over actual stdio after process restart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-delegation-rpc-"));
  const dbPath = path.join(home, "test.db");
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  let child: ReturnType<typeof spawn> | undefined;
  async function start(entry: string, args: string[] = []) {
    const engine = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
      cwd, stdio: ["pipe", "pipe", "pipe"], env: {
        ...windowsTestHome(home), PATH: process.env.PATH,
        MYAGENT_HOME: home, HOME: home, DAEMON_DB_PATH: dbPath, MYAGENT_TRANSPORT: "stdio",
        TASK_QUEUE_AUTO: "0", GROUP_BOARD_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
      }
    });
    child = engine;
    engine.stderr.resume();
    return engine;
  }
  try {
    const seed = await start("-e", [`
      import("./src/db/sqlite.ts").then(({daemonDb: db}) => {
        db.createTask({id:"task_demo",prompt:"fixture",workspacePath:process.env.MYAGENT_HOME,isolation:"local"});
        for (const [id, title, summary] of [["bt_a","Docs","12 checks"],["bt_b","Sibling","not visible"]]) {
          db.appendTaskEvent("task_demo",{type:"ephemeral.task_published",boardTaskId:id,title});
          db.appendTaskEvent("task_demo",{type:"ephemeral.task_claimed",boardTaskId:id,agentId:"ea_one",agentName:"Worker"});
          db.appendTaskEvent("task_demo",{type:"ephemeral.progress",boardTaskId:id,phase:"Analyzing",summary,toolArgs:"never return"});
        }
        db.appendTaskEvent("task_demo",{type:"ephemeral.task_finished",boardTaskId:"bt_a",status:"completed",outputSummary:"Done"});
        db.updateTaskStatus("task_demo","completed");
        db.db.close();
      }).catch(()=>process.exit(1));`]);
    seed.stdout.resume();
    const [seedCode] = await once(seed, "close");
    expect(seedCode).toBe(0);
    const engine = await start("src/index.ts");
    const closed = once(engine, "close");
    const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(20_000) })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc<T>(method: string, params: object): Promise<T> {
      const current = ++id;
      engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: current, method, params }) + "\n");
      for (;;) {
        const next = await lines.next();
        if (next.done) throw new Error("isolated engine closed");
        const message = JSON.parse(next.value);
        if (message.id !== current) continue;
        if (message.error) throw new Error(String(message.error.message));
        return message.result;
      }
    }
    expect(await rpc("system.ping", {})).toMatchObject({ status: "alive" });
    expect(await rpc("task.delegation.read", { taskId: "task_missing", boardTaskId: "bt_a" })).toBeNull();
    const current = await rpc<DelegatedTaskDetail>("task.delegation.read", { taskId: "task_demo", boardTaskId: "bt_a", limit: 2 });
    expect(current).toMatchObject({ status: "completed", attemptId: null, title: "Docs", agentName: "Worker" });
    expect(current.canStop).not.toBe(true);
    expect(await rpc("task.delegation.stop", {
      taskId: "task_demo", boardTaskId: "bt_a", attemptId: "legacy-is-not-live"
    })).toEqual({ status: "not_active" });
    expect(current.events).toMatchObject([{ kind: "progress", text: "12 checks" }, { kind: "finished", text: "Done" }]);
    expect(JSON.stringify(current)).not.toMatch(/not visible|never return/);
    const earlier = await rpc<DelegatedTaskDetail>("task.delegation.read", {
      taskId: "task_demo", boardTaskId: "bt_a", beforeSeq: current.nextBeforeSeq
    });
    expect(earlier.status).toBe("completed");
    expect(earlier.events.map(e => e.kind)).toEqual(["published", "claimed"]);
    engine.stdin.end();
    expect((await closed)[0]).toBe(0);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "close");
      child.kill("SIGKILL");
      await done;
    }
    fs.rmSync(home, { force: true, recursive: true });
  }
}, 30_000);
