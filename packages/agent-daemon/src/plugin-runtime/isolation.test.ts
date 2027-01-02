import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { buildSeccompFilterInstructions } from "../sandbox/linux-seccomp.js";
import { expect, test } from "vitest";
import { bundledNodePath, nodeResolutionFlags } from "./executor.js";
import { isolatedEnvironment, resolvePluginEntry, spawnIsolatedPlugin } from "./isolation.js";

test("启动策略不能被环境变量改写", () => {
  for (const key of ["NODE_OPTIONS", "Path", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD", "HOME", "BASH_ENV", "HTTPS_PROXY"]) {
    expect(() => isolatedEnvironment("/isolated", { [key]: "x" })).toThrow(/禁止/);
  }
  expect(isolatedEnvironment("/isolated", { VISIBLE: "1" })).toMatchObject({ HOME: "/isolated", VISIBLE: "1" });
});

test("不用 Node 权限参数，内核仍将插件限制到自身代码并拒绝外部文件、写入、网络和子进程", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "isolation-test-")));
  const file = path.join(root, "test.mjs");
  const secret = path.join(root, "other.txt");
  const target = path.join(root, "write.txt");
  const server = createServer(socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    fs.writeFileSync(secret, "outside");
    fs.writeFileSync(file, `import fs from "node:fs";
import net from "node:net";
import { spawnSync } from "node:child_process";
const [secret,target,port] = process.argv.slice(2);
const allowed = fn => { try { fn(); return true; } catch { return false; } };
const network = await new Promise(resolve => {
  const socket = net.connect(Number(port),"127.0.0.1");
  socket.on("connect", () => {socket.end();resolve(true)});
  socket.on("error", () => resolve(false));
});
// Reuse the inherited streams so the child probe tests process creation,
// without first creating a second set of Windows named pipes.
const probe = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "inherit", timeout: 5000 });
if (probe.error?.code === "ETIMEDOUT") throw probe.error;
console.log(JSON.stringify({
  ...(process.platform === "darwin" && {
    privateDirectory: process.cwd() === process.env.HOME && process.cwd().includes("/ocira-child-"),
    listParent: allowed(() => fs.readdirSync("..")),
    scratchWrite: allowed(() => fs.writeFileSync("scratch.txt","fail"))
  }),
  code: allowed(() => fs.readFileSync(new URL(import.meta.url))),
  read: allowed(() => fs.readFileSync(secret)),
  stat: allowed(() => fs.statSync(secret)),
  write: allowed(() => fs.writeFileSync(target,"fail")),
  child: probe.status === 0,
  network
}));`);
    const child = spawnIsolatedPlugin({
      // Release tests exercise the actual signed interpreter. Keep --permission
      // off for this probe to test the OS boundary independently of Node.
      executable: process.env.OCIRA_TEST_SIDECAR ? bundledNodePath(process.env.OCIRA_TEST_SIDECAR) : process.execPath,
      args: [...nodeResolutionFlags(), ...(process.env.OCIRA_TEST_SIDECAR && process.platform === "darwin" ? ["--jitless"] : []),
        file, secret, target, String((server.address() as {port: number}).port)],
      code: [file]
    });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 25_000);
    const [status] = await once(child, "close").finally(() => clearTimeout(watchdog));
    expect(status, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      ...(process.platform === "darwin" && { privateDirectory: true, listParent: false, scratchWrite: false }),
      code: true, read: false, stat: false, write: false, child: false, network: false });
    expect(fs.existsSync(target)).toBe(false);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("入口必须位于登记的插件包，禁止通过链接扩大代码读取范围", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "entry-test-"));
  try {
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(root, "other.mjs"), "");
    fs.symlinkSync(root, path.join(pkg, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolvePluginEntry(pkg, "../other.mjs")).toThrow(/超出/);
    expect(() => resolvePluginEntry(pkg, "link/other.mjs")).toThrow(/目录内/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(["arm64", "x64"] as const)("Linux %s 插件策略仅允许创建线程，禁止建立外部连接", arch => {
  const program = buildSeccompFilterInstructions({ arch, denyNetworkSockets: true, plugin: true });
  const run = (nr: number, arg = 0) => {
    let accumulator = 0;
    for (let pc = 0; pc < program.length; pc++) {
      const { code, jt, jf, k } = program[pc];
      switch (code) {
        case 0x20: accumulator = k === 4 ? program[1].k : k === 0 ? nr : arg; break;
        case 0x15: pc += accumulator === k ? jt : jf; break;
        case 0x45: pc += (accumulator & k) !== 0 ? jt : jf; break;
        case 0x06: return k;
        default: throw new Error("未知 seccomp 指令");
      }
    }
    throw new Error("seccomp 分支未终止");
  };
  const clone = arch === "x64" ? 56 : 220;
  expect(run(clone, 0x10000)).toBe(0x7fff0000);
  expect(run(clone)).toBe(0x50001);
  expect(run(435)).toBe(0x50026);
  expect(run(arch === "x64" ? 41 : 198, 2)).toBe(0x50001);
  expect(run(arch === "x64" ? 101 : 117)).toBe(0x50001);
  if (arch === "x64") for (const nr of [57, 58]) expect(run(nr)).toBe(0x50001);
});

test("PluginProcessHost 向隔离 node-child 注入声明式 config 与显式 env，不泄露宿主密钥", async () => {
  const { PluginProcessHost } = await import("./host.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-cfg-host-"));
  const entry = path.join(dir, "plugin.mjs");
  fs.writeFileSync(
    entry,
    `
    import readline from "node:readline";
    let receivedConfig = null;
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const req = JSON.parse(line);
      if (req.method === "plugin.hello") {
        receivedConfig = req.params.config ?? null;
        process.stdout.write(JSON.stringify({ protocol: 1, id: req.id, result: { protocol: 1, ok: true } }) + "\\n");
      } else if (req.method === "plugin.probe") {
        process.stdout.write(JSON.stringify({
          protocol: 1,
          id: req.id,
          result: {
            config: receivedConfig,
            customEnv: process.env.PLUGIN_SECRET_KEY ?? null,
            hostLeaked: process.env.OPENAI_API_KEY ?? null
          }
        }) + "\\n");
      }
    });
    `
  );
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-host-must-never-leak";
  const host = new PluginProcessHost({
    pluginId: "cfg-test",
    manifest: {
      schemaVersion: 1, id: "cfg-test", name: "cfg-test", version: "1.0.0", description: "",
      kinds: ["tool"], provides: ["tools"], runtime: "node-child", entry: "plugin.mjs",
      inject: [], depends: [], apiVersion: "1.0.0", permissions: [], platforms: [], inferred: false, metadata: {}
    },
    entry,
    env: { PLUGIN_SECRET_KEY: "vault-secret-123" },
    pluginConfig: { region: "ap-east", dryRun: true },
    adapter: { onCapability: async () => null }
  });
  try {
    await host.start();
    const probe = await host.call("plugin.probe");
    expect(probe).toEqual({
      config: { region: "ap-east", dryRun: true },
      customEnv: "vault-secret-123",
      hostLeaked: null
    });
  } finally {
    await host.stop();
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
