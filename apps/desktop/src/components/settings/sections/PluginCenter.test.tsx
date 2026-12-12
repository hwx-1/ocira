import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { setLanguage } from "../../../lib/i18n";
import { SettingsProvider, type SettingsContextValue } from "../context";
import {
  buildEnableConfirmation,
  PluginCenter,
  installLocalPlugin,
  installNpmPlugin,
  PluginRuntimeError,
  PluginStatusBadge,
  setPluginEnabledWithConfirmation
} from "./PluginCenter";

vi.mock("../../../lib/daemon-rpc", () => ({ daemonRpc: { request: vi.fn() } }));

function makePlugin(permissions: Array<Record<string, unknown>> = []) {
  return {
    id: "imported-folder:risky:abc123",
    status: "running",
    runtimeState: { status: "running", toolCount: 7, lastError: "worker exited: ENOENT /opt/plugin/server" },
    manifest: { id: "risky", name: "Risky", permissions }
  } as unknown as PluginRecordView;
}

afterEach(() => {
  setLanguage("zh");
  vi.clearAllMocks();
});

describe("插件安装确认", () => {
  it.each(["folder", "zip"] as const)("%s 未确认时不发 RPC，勾选后发送修剪后的真实路径", async (sourceType) => {
    const request = vi.fn().mockResolvedValue({ scanned: [] });

    await expect(installLocalPlugin({
      sourceType,
      sourcePath: "  /Users/me/plugins/demo  ",
      confirmed: false
    }, request)).rejects.toThrow("请先勾选来源与版本确认");
    expect(request).not.toHaveBeenCalled();

    await expect(installLocalPlugin({
      sourceType,
      sourcePath: "  /Users/me/plugins/demo  ",
      confirmed: true
    }, request)).resolves.toEqual({ scanned: [] });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("pluginV2.install", {
      sourceType,
      sourcePath: "/Users/me/plugins/demo",
      confirmSource: true,
      confirmPermissions: true
    });
  });

  it("空路径即使勾选也不会发安装 RPC", async () => {
    const request = vi.fn();
    await expect(installLocalPlugin({ sourceType: "folder", sourcePath: "  ", confirmed: true }, request))
      .rejects.toThrow("请填写或选择本地路径");
    expect(request).not.toHaveBeenCalled();
  });

  it("npm 安装固定版本与 integrity，且同样受来源确认约束", async () => {
    const request = vi.fn().mockResolvedValue({});
    const input = {
      packageName: "@scope/plugin",
      version: "1.2.3",
      expectedIntegrity: "sha512-verified",
      confirmed: false
    };

    await expect(installNpmPlugin(input, request)).rejects.toThrow("请先勾选来源与版本确认");
    expect(request).not.toHaveBeenCalled();

    await installNpmPlugin({ ...input, confirmed: true }, request);
    expect(request).toHaveBeenCalledWith("pluginV2.install", {
      sourceType: "npm",
      packageName: "@scope/plugin",
      version: "1.2.3",
      expectedIntegrity: "sha512-verified",
      confirmSource: true,
      confirmPermissions: true
    });
  });
});

describe("高风险权限确认与运行时状态", () => {
  const permissions = [
    { permission: "process.spawn", commands: ["/opt/node/bin/node", "server.js", "--stdio"] },
    { permission: "file.write", paths: ["/Users/me/project/.plugin-data"] },
    { permission: "env.read", envKeys: ["PLUGIN_API_TOKEN"] }
  ];

  it("确认文案展示真实 command/path/env；取消不启用，确认后 approvePermissions:true", async () => {
    const plugin = makePlugin(permissions);
    const message = buildEnableConfirmation(plugin);
    expect(message).toContain("/opt/node/bin/node server.js --stdio");
    expect(message).toContain("/Users/me/project/.plugin-data");
    expect(message).toContain("PLUGIN_API_TOKEN");

    const request = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn(() => false);
    await setPluginEnabledWithConfirmation(plugin, true, cancel, request);
    expect(cancel).toHaveBeenCalledWith(message);
    expect(request).not.toHaveBeenCalled();

    const accept = vi.fn(() => true);
    await setPluginEnabledWithConfirmation(plugin, true, accept, request);
    expect(request).toHaveBeenCalledWith("pluginV2.setEnabled", {
      pluginId: plugin.id,
      enabled: true,
      approvePermissions: true
    });
  });

  it("停用不触发高风险确认，也不额外授予权限", async () => {
    const plugin = makePlugin(permissions);
    const confirm = vi.fn(() => true);
    const request = vi.fn().mockResolvedValue(undefined);
    await setPluginEnabledWithConfirmation(plugin, false, confirm, request);
    expect(confirm).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("pluginV2.setEnabled", {
      pluginId: plugin.id,
      enabled: false
    });
  });

  it("英文文案随插件中心 i18n 切换", () => {
    setLanguage("en");
    expect(buildEnableConfirmation(makePlugin(permissions))).toContain("Review the exact commands");
  });

  it("状态徽标显示 toolCount，运行时错误显示 lastError", () => {
    const plugin = makePlugin();
    const badge = renderToStaticMarkup(<PluginStatusBadge plugin={plugin} />).replace(/<!--.*?-->/g, "");
    expect(badge).toContain("running · 7 tools");

    const error = renderToStaticMarkup(<PluginRuntimeError plugin={plugin} />);
    expect(error).toContain("worker exited: ENOENT /opt/plugin/server");
    expect(renderToStaticMarkup(<PluginRuntimeError plugin={{ runtimeState: undefined }} />)).toBe("");
  });
});

describe("插件中心安装表单", () => {
  it("首屏提供来源确认框与 folder/zip/npm 入口，默认未勾选", () => {
    const settings = { connected: true } as SettingsContextValue;
    const html = renderToStaticMarkup(
      <SettingsProvider value={settings}>
        <PluginCenter />
      </SettingsProvider>
    );

    expect(html).toContain("我已核对来源、版本和权限，确认安装");
    expect(html).toContain("导入文件夹");
    expect(html).toContain("导入 zip");
    expect(html).toContain("下载并安装指定版本");
    expect(html).toContain('type="checkbox"');
    expect(html).not.toMatch(/type="checkbox"[^>]*\schecked(?:=|\s|\/>)/);
  });
});
