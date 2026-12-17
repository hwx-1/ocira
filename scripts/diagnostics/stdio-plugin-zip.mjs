import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";

// Run the packaged daemon in a disposable home, with both supported local ZIP formats.
const binary = process.argv[2] && path.resolve(process.argv[2]);
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-plugin-zip.mjs /path/to/compiled-daemon");
const AdmZip = createRequire(new URL("../../packages/agent-daemon/package.json", import.meta.url))("adm-zip");
const temp = await realpath(await mkdtemp(path.join(tmpdir(), "ocira-zip-")));
const home = path.join(temp, "home");
const experts = path.join(home, "experts");
const source = path.join(temp, "插件包.zip");

function launch() {
  const processEnv = process.env;
  const child = spawn(binary, [], { cwd: temp, windowsHide: true, env: {
    EXPERTS_DIR: experts, TEMP: temp, TMP: temp, TMPDIR: temp, LOCALAPPDATA: home, APPDATA: home,
    PATH: processEnv.PATH, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, MYAGENT_TRANSPORT: "stdio",
    BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0", ...(processEnv.SystemRoot ? { SystemRoot: processEnv.SystemRoot } : {}),
  } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "", seq = 0, operation = "";
  child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-1000); });
  const closed = new Promise(resolve => child.once("close", resolve));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 40_000);
  return {
    async rpc(method, params = {}) {
      operation = method;
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error(`Sidecar exited at ${operation}: ${stderr}`);
        const frame = JSON.parse(line.value);
        if (frame.id !== id) continue;
        if (frame.error) throw Object.assign(new Error(`${method}: ${frame.error.message}`), { rpc: true });
        return frame.result;
      }
    },
    async close() {
      child.stdin.end();
      try { assert.equal(await closed, 0, stderr); } finally { clearTimeout(watchdog); }
    },
  };
}

let engine;
try {
  await mkdir(experts, { recursive: true });
  engine = launch();
  const archive = new AdmZip();
  archive.addFile("demo/plugin.json", Buffer.from(JSON.stringify({
    schemaVersion: 1, id: "zip-fixture", name: "ZIP fixture", version: "1.0.0",
    kinds: ["tool"], runtime: "declarative", permissions: []
  })));
  archive.addFile("demo/说明.md", Buffer.from("测试文件"));
  archive.writeZip(source);
  const request = { sourceType: "zip", sourcePath: source, confirmSource: true, confirmPermissions: true };
  await assert.rejects(engine.rpc("pluginV2.install", { ...request, confirmSource: false }), /确认/);
  const installed = await engine.rpc("pluginV2.install", request);
  assert.equal(installed.managed, true);
  assert.equal(installed.packageName, "zip-fixture");
  assert.match(installed.integrity, /^sha256-/);
  assert.equal(await readFile(path.join(installed.directory, "说明.md"), "utf8"), "测试文件");
  const receipt = JSON.parse(await readFile(path.join(installed.directory, ".myagent-install.json"), "utf8"));
  assert.equal(receipt.scriptsExecuted, false);

  await writeFile(source, "truncated");
  await assert.rejects(engine.rpc("pluginV2.install", request), error => error.rpc === true);
  assert.equal(await readFile(path.join(installed.directory, "说明.md"), "utf8"), "测试文件");

  const legacy = new AdmZip();
  const expert = "---\nid: zipwriter\nname: 文档\n---\n检查用例。";
  legacy.addFile("legacy/plugin.json", Buffer.from(JSON.stringify({ id: "zip-legacy" })));
  legacy.addFile("legacy/experts/writer.md", Buffer.from(expert));
  legacy.writeZip(source);
  const plugin = await engine.rpc("plugin.install", { source });
  assert.deepEqual(plugin.expertIds, ["zipwriter"]);
  assert.equal(await readFile(path.join(experts, "zip-legacy__writer.md"), "utf8"), expert);
  assert.equal((await engine.rpc("plugin.uninstall", { pluginId: plugin.id })).uninstalled, true);
  console.log("PASS packaged stdio ZIP imports, consent, Unicode, failed upgrade and legacy experts");
} finally {
  try { await engine?.close(); } finally { await rm(temp, { force: true, recursive: true }); }
}
