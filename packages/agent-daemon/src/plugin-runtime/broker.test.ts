import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginManifest } from "@myagent/protocol-sdk/plugin-kernel";
import { buildPluginEnv, CapabilityBroker, redactPluginText, type CapabilityContext } from "./broker.js";

let tmp: string;
let allowed: string;
let outside: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-broker-"));
  allowed = path.join(tmp, "allowed");
  fs.mkdirSync(allowed);
  outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(allowed, "a.txt"), "allowed-content");
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside-secret");
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function ctx(permissions: PluginManifest["permissions"], grants: CapabilityContext["grants"] = []): CapabilityContext {
  return {
    pluginId: "plugin-test",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "test",
      name: "test",
      version: "1.0.0",
      description: "",
      kinds: ["tool"],
      provides: ["tools"],
      runtime: "node-child",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions,
      platforms: [],
      inferred: false,
      metadata: {}
    },
    grants
  };
}

describe("CapabilityBroker 文件与环境权限", () => {
  it("清单内读取成功，未声明权限、任意 RPC 和路径逃逸默认拒绝", async () => {
    const broker = new CapabilityBroker();
    const readCtx = ctx([{ permission: "file.read", paths: [allowed] }], [
      { permission: "file.read", decision: "allow", scope: "permanent" }
    ]);
    const result = await broker.request(readCtx, { method: "fs.readFile", params: { path: path.join(allowed, "a.txt") } }) as { content: string };
    expect(result.content).toBe("allowed-content");

    await expect(broker.request(readCtx, { method: "fs.readFile", params: { path: path.join(outside, "secret.txt") } }))
      .rejects.toThrow(/PATH_ESCAPE|授权根/);
    // Windows junctions exercise a real linked parent without requiring Developer Mode.
    const link = path.join(allowed, "link");
    const windows = process.platform === "win32";
    fs.symlinkSync(windows ? outside : path.join(outside, "secret.txt"), link, windows ? "junction" : "file");
    const linkedFile = windows ? path.join(link, "secret.txt") : link;
    expect(fs.readFileSync(linkedFile, "utf8")).toBe("outside-secret");
    await expect(broker.request(readCtx, { method: "fs.readFile", params: { path: linkedFile } }))
      .rejects.toThrow(/PATH_ESCAPE|realpath/);
    await expect(broker.request(readCtx, { method: "process.spawn", params: { command: "echo" } }))
      .rejects.toThrow(/未开放|未声明/);

    const noDeclaration = ctx([]);
    await expect(broker.request(noDeclaration, { method: "fs.readFile", params: { path: path.join(allowed, "a.txt") } }))
      .rejects.toThrow(/未声明/);
  });

  it("env.read 只能读取逐项声明的键，子进程环境默认剔除敏感变量", async () => {
    const previous = process.env.MYAGENT_TEST_VISIBLE;
    process.env.MYAGENT_TEST_VISIBLE = "yes";
    try {
      const broker = new CapabilityBroker();
      const envCtx = ctx([{ permission: "env.read", envKeys: ["MYAGENT_TEST_VISIBLE"] }], [
        { permission: "env.read", decision: "allow", scope: "permanent" }
      ]);
      await expect(broker.request(envCtx, { method: "env.read", params: { keys: ["AWS_SECRET_ACCESS_KEY"] } }))
        .rejects.toThrow(/不允许读取环境变量/);
      const env = await broker.request(envCtx, { method: "env.read", params: { keys: ["MYAGENT_TEST_VISIBLE"] } });
      expect(env).toEqual({ MYAGENT_TEST_VISIBLE: "yes" });

      const childEnv = buildPluginEnv(["MYAGENT_TEST_VISIBLE", "CLOUD_REFRESH_TOKEN"], {
        PATH: "/usr/bin",
        MYAGENT_TEST_VISIBLE: "yes",
        CLOUD_REFRESH_TOKEN: "must-not-pass",
        OPENAI_API_KEY: "must-not-pass-either"
      });
      expect(childEnv.MYAGENT_TEST_VISIBLE).toBe("yes");
      expect(childEnv.CLOUD_REFRESH_TOKEN).toBeUndefined();
      expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.MYAGENT_TEST_VISIBLE;
      else process.env.MYAGENT_TEST_VISIBLE = previous;
    }
  });
});

describe("CapabilityBroker 审批与脱敏", () => {
  it("once 每次都询问，session 批准后复用，deny 优先", async () => {
    const approve = vi.fn(async () => true);
    const broker = new CapabilityBroker(approve);
    const fileWrite = [{ permission: "file.write", paths: [allowed] }] as PluginManifest["permissions"];
    const once = ctx(fileWrite, [{ permission: "file.write", decision: "allow", scope: "once" }]);
    await broker.request(once, { method: "fs.writeFile", params: { path: path.join(allowed, "a.txt"), content: "1" } });
    await broker.request(once, { method: "fs.writeFile", params: { path: path.join(allowed, "a.txt"), content: "2" } });
    expect(approve).toHaveBeenCalledTimes(2);

    approve.mockClear();
    const session = ctx(fileWrite, [{ permission: "file.write", decision: "allow", scope: "session" }]);
    session.invocation = { taskId: "test", abortSignal: new AbortController().signal };
    await broker.request(session, { method: "fs.writeFile", params: { path: path.join(allowed, "a.txt"), content: "3" } });
    await broker.request(session, { method: "fs.writeFile", params: { path: path.join(allowed, "a.txt"), content: "4" } });
    expect(approve).toHaveBeenCalledTimes(1);

    const denied = ctx(fileWrite, [{ permission: "file.write", decision: "deny", scope: "permanent" }]);
    await expect(broker.request(denied, { method: "fs.writeFile", params: { path: path.join(allowed, "a.txt"), content: "x" } }))
      .rejects.toThrow(/拒绝/);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("日志文本遮蔽 Bearer/token，未知能力不返回假成功", async () => {
    expect(redactPluginText("Authorization: Bearer abcdef123456 and refreshToken=supersecret"))
      .not.toContain("abcdef123456");
    expect(redactPluginText("refreshToken=supersecret")).not.toContain("supersecret");
    const broker = new CapabilityBroker();
    const model = ctx([{ permission: "model.invoke" }], [{ permission: "model.invoke", decision: "allow", scope: "permanent" }]);
    await expect(broker.request(model, { method: "model.invoke" })).rejects.toThrow(/尚未接入/);
  });
});

it("变量授权根不能经由父目录或链接扩大，宿主策略目录和硬链接不可写", async () => {
  const broker = new CapabilityBroker();
  fs.symlinkSync(outside, path.join(allowed, "links"), process.platform === "win32" ? "junction" : "dir");
  fs.linkSync(path.join(outside, "secret.txt"), path.join(allowed, "alias"));
  for (const [root, file] of [
    ["${workspace}/../outside", "secret.txt"], ["${workspace}/links", "secret.txt"],
    ["${workspace}", ".git/config"], ["${workspace}", "alias"], ["${workspace}", ".ocira/settings"]
  ]) {
    const context = ctx([{ permission: "file.write", paths: [root] }],
      [{ permission: "file.write", decision: "allow", scope: "permanent" }]);
    context.projectRoots = [allowed];
    await expect(broker.request(context, { method: "fs.writeFile", params: { path: file, content: "no" } }))
      .rejects.toThrow("PATH_ESCAPE");
  }
  expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("outside-secret");
});

it("明确授权也不能从宿主读取密钥，无任务时不复用会话授权", async () => {
  const approve = vi.fn(async () => true);
  const broker = new CapabilityBroker(approve);
  const context = ctx([{ permission: "env.read", envKeys: ["OPENAI_API_KEY", "LANG"] }],
    [{ permission: "env.read", decision: "allow", scope: "session" }]);
  await expect(broker.request(context, { method: "env.read", params: { keys: ["OPENAI_API_KEY"] } }))
    .rejects.toThrow("UNAUTHORIZED");
  approve.mockClear();
  for (let i = 0; i < 2; i++) await broker.request(context, { method: "env.read", params: { keys: ["LANG"] } });
  expect(approve).toHaveBeenCalledTimes(2);
});
