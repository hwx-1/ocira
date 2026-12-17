import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginManifest } from "@myagent/protocol-sdk/plugin-kernel";
import { CapabilityBroker } from "./broker.js";
import { PluginProcessHost } from "./host.js";

const hosts: PluginProcessHost[] = [];
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "fixtures/echo-plugin.mjs");
const tsxImport = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const nodeArgs = ["--import", tsxImport];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-host-"));

function manifest(permissions: PluginManifest["permissions"] = []): PluginManifest {
  return {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: "echo",
    name: "echo",
    version: "1.0.0",
    description: "",
    kinds: ["tool"],
    provides: ["tools"],
    runtime: "node-child",
    entry,
    inject: [],
    depends: [],
    apiVersion: "1.0.0",
    permissions,
    platforms: [],
    inferred: false,
    metadata: {}
  };
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("PluginProcessHost 真实子进程", () => {
  it("完成握手、双向 RPC 和 capability 授权调用，stop 回收进程", async () => {
    const file = path.join(tmp, "a.txt");
    fs.writeFileSync(file, "from-child");
    const broker = new CapabilityBroker();
    const host = new PluginProcessHost({
      pluginId: "echo-id",
      manifest: manifest([{ permission: "file.read", paths: [tmp] }]),
      entry,
      nodeArgs,
      nodePermissionArgs: [],
      adapter: {
        onCapability: async (request) => broker.request({
          pluginId: "echo-id",
          manifest: manifest([{ permission: "file.read", paths: [tmp] }]),
          grants: [{ permission: "file.read", decision: "allow", scope: "permanent" }]
        }, { method: request.method, params: request.params as Record<string, unknown> })
      }
    });
    hosts.push(host);
    await host.start();
    const result = await host.call("test.echo", { hello: "world" }) as { echo: { hello: string }; pid: number };
    expect(result.echo).toEqual({ hello: "world" });
    expect(result.pid).toBeGreaterThan(0);

    const read = await host.call("test.read", { path: file }) as { content: string };
    expect(read.content).toBe("from-child");
    const snapshot = host.snapshot();
    expect(snapshot.running).toBe(true);
    await host.stop();
    expect(host.snapshot().running).toBe(false);
  }, 30_000);

  it("调用超时后返回错误，崩溃被捕获且不影响宿主", async () => {
    const host = new PluginProcessHost({
      pluginId: "echo-id",
      manifest: manifest(),
      entry,
      nodeArgs,
      nodePermissionArgs: [],
      adapter: { onCapability: async () => undefined }
    });
    hosts.push(host);
    await host.start();
    await expect(host.call("test.hang", {}, 150)).rejects.toThrow(/超时/);
    await host.call("test.crash");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.snapshot().running).toBe(false);
    expect(host.snapshot().lastExitCode).toBe(17);
  }, 30_000);
});
