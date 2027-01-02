import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { create } from "tar";
import { expect, it } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { startIsolatedDaemon } from "./isolated-daemon.js";

it("npm MCP 解析依赖、安装不执行脚本、授权后隔离运行、撤权及内容复核", async () => {
  const daemon = await startIsolatedDaemon({ executable: process.env.OCIRA_TEST_SIDECAR });
  const archives = new Map<string, Buffer>();
  const root = "@fixture/server";
  const version = "1.0.0";
  const bin = { "fixture-mcp": "./main.mjs" };
  const marker = path.join(daemon.workspace, "install-ran");
  const outside = path.join(daemon.workspace, "outside");
  const server = http.createServer((req, res) => {
    const url = req.url!.slice(1);
    const name = url.replace(/\.tgz$/, "");
    const bytes = archives.get(name);
    if (!bytes) { res.writeHead(404); res.end(); return; }
    if (name !== url) { res.end(bytes); return; }
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const dist = { tarball: registry + "/" + name + ".tgz", integrity };
    res.end(JSON.stringify({ "dist-tags": { latest: version },
      versions: { [version]: { name, version, bin: name === root ? bin : undefined, dist } } }));
  });
  let registry: string;
  try {
    fs.writeFileSync(outside, "outside package");
    const pack = async (name: string, extra: object, file: string, source: string) => {
      const cwd = fs.mkdtempSync(path.join(daemon.workspace, "pkg-"));
      const dir = path.join(cwd, "package");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name, version, ...extra, scripts: { postinstall: `node -e "require('fs').writeFileSync('${marker}', 'ran')"` }
      }));
      fs.writeFileSync(path.join(dir, file), source);
      const archive = path.join(cwd, "package.tgz");
      await create({ file: archive, cwd, gzip: true }, ["package"]);
      archives.set(name, fs.readFileSync(archive));
    };
    await pack("fixture-lib", { main: "main.cjs" }, "main.cjs", "module.exports = 42;");
    const source = fs.readFileSync(new URL("../mcp/fixtures/server.mjs", import.meta.url), "utf8");
    await pack(root, { bin, dependencies: { "fixture-lib": "^1.0.0" } }, "main.mjs", `
      import value from "fixture-lib";
      import fs from "node:fs";
      if (value !== 42) process.exit(21);
      try { fs.readFileSync(${JSON.stringify(outside)}); process.exit(22); }
      catch (e) { if (!["ERR_ACCESS_DENIED", "EACCES", "EPERM"].includes(e.code)) throw e; }
      ${source}`);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    registry = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const query = { packageName: root, registry };
    const preview = await daemon.rpc<{ integrity: string }>("pluginV2.resolve", query);
    expect(preview).toMatchObject({ name: root, version, bins: [{ name: "fixture-mcp", entry: "./main.mjs" }] });
    const input = { ...query, sourceType: "npm", version, expectedIntegrity: preview.integrity,
      confirmSource: true, confirmPermissions: true, mcpBin: "fixture-mcp", expectedEntry: "./main.mjs", mcpArgs: ["--stdio"] };
    await expect(daemon.rpc("pluginV2.install", { ...input, expectedEntry: "other.mjs" })).rejects.toThrow(/入口/);
    await expect(daemon.rpc("pluginV2.install", { ...input, mcpArgs: ["--eval", "1"] })).rejects.toThrow(/stdio/);
    await expect(daemon.rpc("pluginV2.install", { ...input, expectedIntegrity: "wrong" })).rejects.toThrow(/摘要/);
    const result = await daemon.rpc<{ scanned: PluginRecordView[]; directory: string }>("pluginV2.install", input);
    const [record] = result.scanned;
    expect(record.enabled).toBe(false);
    expect(record.source.origin).toEqual({ kind: "npm", registry, packageName: root, version, integrity: preview.integrity });
    await expect(daemon.rpc("pluginV2.install", { sourcePath: result.directory, sourceType: "folder",
      confirmSource: true, confirmPermissions: true })).rejects.toThrow();
    const file = path.join(result.directory, ".myagent-install.json");
    const receipt = fs.readFileSync(file, "utf8");
    const modified = JSON.parse(receipt);
    modified.origin.registry = "https://example.org";
    fs.writeFileSync(file, JSON.stringify(modified));
    await expect(daemon.rpc("pluginV2.setEnabled", { pluginId: record.id, fingerprint: record.fingerprint,
      enabled: true, approvePermissions: true })).rejects.toThrow(/安装记录/);
    await expect(daemon.rpc("pluginV2.install", input)).rejects.toThrow(/安装目录已被占用/);
    expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: record.id })).source.origin).toEqual(record.source.origin);
    fs.writeFileSync(file, receipt);
    expect(record.manifest.metadata.args).toEqual(["./main.mjs", "--stdio"]);
    expect(fs.existsSync(marker)).toBe(false);
    const identity = { pluginId: record.id, fingerprint: record.fingerprint };
    for (const [method, params] of [
      ["pluginV2.setEnabled", { enabled: true, approvePermissions: true }],
      ["pluginV2.approvePermissions", {}],
      ["pluginV2.setPermissions", { permissions: [] }],
      ["pluginV2.uninstall", { deleteFiles: true }]
    ] as const) {
      await expect(daemon.rpc(method, { pluginId: record.id, ...params })).rejects.toThrow(/指纹/);
    }
    expect((await daemon.rpc<PluginRecordView>("pluginV2.get", { pluginId: record.id })).permissions).toEqual([]);
    expect(fs.existsSync(result.directory)).toBe(true);
    const enable = (approvePermissions: boolean) => daemon.rpc<PluginRecordView>("pluginV2.setEnabled",
      { ...identity, enabled: true, approvePermissions });
    await expect(enable(false)).rejects.toThrow(/process.spawn/);
    const running = await enable(true);
    expect(running.runtimeState, JSON.stringify(running.runtimeState)).toMatchObject({ status: "running", toolCount: 2 });
    const decide = (decision: string) => daemon.rpc<PluginRecordView>("pluginV2.setPermissions",
      { ...identity, permission: "process.spawn", decision });
    expect((await decide("deny")).runtimeState).toMatchObject({ status: "disabled", toolCount: 0 });
    await expect(enable(true)).rejects.toThrow(/process.spawn/);
    await decide("allow");
    fs.appendFileSync(path.join(result.directory, "node_modules/fixture-lib/main.cjs"), "// updated");
    await expect(enable(true)).rejects.toThrow(/文件已变化/);
    await decide("deny");
    await expect(decide("allow")).rejects.toThrow(/文件已变化/);
    await decide("deny");
    const latest = await daemon.rpc<PluginRecordView>("pluginV2.get", identity);
    expect(latest.enabled).toBe(false);
    expect(latest.permissions[0].decision).toBe("deny");
    await expect(daemon.rpc("pluginV2.uninstall", { ...identity, fingerprint: "stale", deleteFiles: true })).rejects.toThrow(/已更新/);
    await daemon.rpc("pluginV2.uninstall", { ...identity, deleteFiles: true });
    expect(fs.existsSync(result.directory)).toBe(false);

    // Single-step autoEnable install: installs, approves declared launch permissions, enables, and starts running in one RPC.
    const autoResult = await daemon.rpc<{ scanned: PluginRecordView[]; directory: string }>(
      "pluginV2.install",
      { ...input, autoEnable: true }
    );
    const [autoRecord] = autoResult.scanned;
    expect(autoRecord.enabled).toBe(true);
    expect(autoRecord.runtimeState).toMatchObject({ status: "running", toolCount: 2 });
    await daemon.rpc("pluginV2.uninstall", { pluginId: autoRecord.id, fingerprint: autoRecord.fingerprint, deleteFiles: true });
    expect(fs.existsSync(autoResult.directory)).toBe(false);
  } finally {
    server.close();
    server.closeAllConnections();
    await daemon.stop();
  }
}, 60_000);
