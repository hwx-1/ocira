import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginManifest } from "@myagent/protocol-sdk/plugin-kernel";
import { PluginProcessHost } from "../plugin-runtime/host.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const children: PluginProcessHost[] = [];
const parents: string[] = [];

afterEach(async () => {
  for (const host of children.splice(0)) await host.stop();
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("DSH 生产式 Node 权限边界", () => {
  it("纯 JS 子进程可读插件、不可读外部机密；能力代理默认拒绝", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-dsh-security-"));
    parents.push(parent);
    const secret = path.join(parent, "cloud-session.json");
    fs.writeFileSync(secret, JSON.stringify({ refreshToken: "do-not-read" }));
    const manifest = {
      schemaVersion: 1, id: "security", name: "security", version: "1.0.0", description: "",
      kinds: ["dsh-plugin"], provides: ["tools"], runtime: "dsh-child", inject: [], depends: [],
      apiVersion: "1.0.0", permissions: [], platforms: [], inferred: false, metadata: {}
    } satisfies PluginManifest;
    const host = new PluginProcessHost({
      pluginId: "security",
      manifest,
      entry: path.join(here, "fixtures/security-child.mjs"),
      nodePermissionArgs: [
        "--permission",
        `--allow-fs-read=${here}`
      ],
      adapter: {
        onCapability: async () => { throw new Error("UNAUTHORIZED"); }
      }
    });
    children.push(host);
    await host.start();
    const result = await host.call("security.probe", { entry: path.join(here, "fixtures/supported.mjs"), secretPath: secret }) as {
      file: string; secret: string; dynamicImport: string;
    };
    expect(result.file).toBe("allowed");
    expect(result.secret).toBe("ERR_ACCESS_DENIED");
    // 动态 import 同样受 fs-read 限制；这里 entry 位于允许目录，因此应可加载。
    expect(result.dynamicImport).toBe("loaded");
    await expect(host.call("capability.fs.readFile", { path: secret })).rejects.toThrow(/UNKNOWN_METHOD|UNAUTHORIZED/);
  }, 30_000);
});
