import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Run the packaged daemon in a disposable home, with both supported local ZIP formats.
const binary = process.argv[2] && path.resolve(process.argv[2]);
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-plugin-zip.mjs /path/to/compiled-daemon");
// Tauri removes the target suffix when copying agent-daemon into the app.
// A cold Rosetta launch must also translate the bundled Node runtime.
const translated = process.platform === "darwin" && process.arch === "arm64" &&
  execFileSync("/usr/bin/lipo", ["-archs", binary], { encoding: "utf8" }).trim() === "x86_64";
const AdmZip = createRequire(new URL("../../packages/agent-daemon/package.json", import.meta.url))("adm-zip");
const temp = await realpath(await mkdtemp(path.join(tmpdir(), "ocira-zip-")));
const home = path.join(temp, "home");
const experts = path.join(home, "experts");
const source = path.join(temp, "插件包.zip");

function launch() {
  const processEnv = process.env;
  const child = spawn(binary, [], { cwd: temp, windowsHide: true, env: {
    EXPERTS_DIR: experts, TEMP: temp, TMP: temp, TMPDIR: temp, LOCALAPPDATA: home, APPDATA: home,
    PATH: temp, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, MYAGENT_TRANSPORT: "stdio",
    BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0", ...(processEnv.SystemRoot ? { SystemRoot: processEnv.SystemRoot } : {}),
  } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "", seq = 0, operation = "";
  child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-1000); });
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), translated ? 180_000 : 40_000);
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
      try {
        const { code, signal } = await closed;
        assert.equal(code, 0, `Exit at ${operation} (${signal ?? code}): ${stderr}`);
      } finally { clearTimeout(watchdog); }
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

  // PATH contains no node, npm or tsx. Only installed companion binaries
  // may satisfy these starts, even on a CI runner with a global Node.
  for (const [name, kind, fixture, tool] of [
    ["standard", "tool", "plugin-runtime/fixtures/general-plugin.mjs", "echo"],
    ["dsh", "dsh-plugin", "dsh/fixtures/supported.mjs", "dsh_echo"],
    ["provider", "model-provider", "model-provider-runtime/fixtures/provider.mjs", null]
  ]) {
    const pkg = new AdmZip();
    pkg.addFile("plugin.json", Buffer.from(JSON.stringify({
      schemaVersion: 1, id: name, name, version: "1.0.0", kinds: [kind], provides: [tool ? "tools" : "models"],
      entry: "main.mjs", ...(name === "dsh" ? { inject: ["tools", "config", "events", "effect"] } : {})
    })));
    pkg.addFile("main.mjs", await readFile(new URL("../../packages/agent-daemon/src/" + fixture, import.meta.url)));
    pkg.writeZip(source);
    const { scanned: [record] } = await engine.rpc("pluginV2.install", request);
    const pluginId = record.id;
    const { runtimeState } = await engine.rpc("pluginV2.setEnabled", { pluginId, enabled: true, fingerprint: record.fingerprint });
    assert.equal(runtimeState.status, "running", runtimeState.lastError);
    if (tool) {
      assert.equal(runtimeState.toolCount, 1);
      assert.equal(runtimeState.toolIds[0].split(":").at(-1), tool);
    } else {
      const { models } = await engine.rpc("pluginV2.provider.register", { pluginId });
      assert.equal(models.length, 1);
      assert.equal(models[0].actualModelName, "mock-provider-model");
    }
    assert.equal((await engine.rpc("pluginV2.uninstall", { pluginId, fingerprint: record.fingerprint, deleteFiles: true })).filesDeleted, true);
  }
  const projectPath = path.join(temp, "project");
  await mkdir(projectPath);
  const server = fileURLToPath(new URL("../../packages/agent-daemon/src/mcp/fixtures/server.mjs", import.meta.url));
  await writeFile(path.join(projectPath, ".mcp.json"), JSON.stringify({
    mcpServers: { companion: { command: "node", args: [server] } }
  }));
  const { plugins } = await engine.rpc("pluginV2.scan", { projectPaths: [projectPath] });
  const mcp = plugins.find(p => p.name === "companion" && p.projectPath === projectPath);
  assert.ok(mcp, "MCP server missing from project scan");
  await engine.rpc("pluginV2.trustProject", { projectPath, pluginIds: [mcp.id], fingerprint: mcp.fingerprint, confirmed: true, trusted: true });
  const { runtimeState } = await engine.rpc("pluginV2.setEnabled", {
    pluginId: mcp.id, fingerprint: mcp.fingerprint, enabled: true, approvePermissions: true
  });
  assert.equal(runtimeState.status, "running", runtimeState.lastError);
  assert.equal(runtimeState.toolCount, 2);
  await engine.rpc("pluginV2.setEnabled", { pluginId: mcp.id, enabled: false });
  console.log("PASS packaged plugin + DSH + provider + MCP with no system Node on PATH");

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
