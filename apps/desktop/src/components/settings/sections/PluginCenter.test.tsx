import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { setLanguage } from "../../../lib/i18n";
import { SettingsProvider, type SettingsContextValue } from "../context";
import { NpmInstallForm } from "./NpmInstallForm";
import {
  buildEnableConfirmation,
  pluginRelease,
  pluginOriginLabel,
  decidePluginPermission,
  canRestartPlugin,
  exportPluginDiagnostics,
  PluginCenter,
  PluginConflictNote,
  PluginDiagnosticNotes,
  installLocalPlugin,
  installNpmPlugin,
  installedRecord,
  removePluginWithConfirmation,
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
  it("GitHub 子目录显示固定来源，未声明版本时保留引用，授权和移除都显示来源和摘要", async () => {
    const plugin = makePlugin([{ permission: "process.spawn", commands: ["node"] }]);
    plugin.name = "review";
    plugin.version = "0.0.0";
    plugin.manifest.kinds = ["mcp-server"];
    plugin.manifest.metadata = { managed: true };
    const ref = "0123456789abcdef".repeat(2) + "01234567";
    plugin.source = { kind: "explicit-path", sourceKey: "test", root: "/plugins/demo", origin: {
      kind: "github", owner: "org", repo: "demo", packageName: plugin.name, subpath: "skills/one two", ref, integrity: "sha256-AQ=="
    } };
    const url = "https://github.com/org/demo/tree/" + ref + "/skills/one%20two";
    expect(pluginRelease(plugin)).toBe("GitHub 0123456789ab");
    expect(pluginOriginLabel(plugin.source)).toBe(url);
    const confirm = vi.fn((_message: string) => false);
    const rpc = vi.fn();
    await setPluginEnabledWithConfirmation(plugin, true, confirm, rpc);
    await decidePluginPermission(plugin, plugin.manifest.permissions[0], "deny", confirm, rpc);
    await removePluginWithConfirmation(plugin, confirm, rpc);
    expect(confirm).toHaveBeenCalledTimes(3);
    for (const call of confirm.mock.calls) {
      expect(call[0]).toContain(url);
      expect(call[0]).toContain("sha256-AQ==");
    }
    expect(rpc).not.toHaveBeenCalled();
  });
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
      mcpBin: "demo", expectedEntry: "./index.mjs", mcpArgs: ["--stdio"],
      registry: "https://registry.npmjs.org",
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
      mcpBin: "demo", expectedEntry: "./index.mjs", mcpArgs: ["--stdio"],
      registry: "https://registry.npmjs.org",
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

  it("启用远程 MCP 时展示目标主机", () => {
    const plugin = makePlugin([{ permission: "network", hosts: ["localhost:3845"] }]);
    plugin.manifest.kinds = ["mcp-server"];
    expect(buildEnableConfirmation(plugin)).toContain("localhost:3845");
  });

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

  it.each(["zh", "en"] as const)("插件中心的刷新按钮有可读名称 %s", lang => {
    setLanguage(lang);
    const html = renderToStaticMarkup(
      <SettingsProvider value={{ connected: false } as SettingsContextValue}><PluginCenter /></SettingsProvider>
    );
    expect(html).toContain(lang === "zh" ? 'title="刷新"' : 'title="Refresh"');
    expect(html).not.toContain("common.refresh");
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

describe("故障状态与诊断导出", () => {
  it("只有已启用且兼容的代码运行时可重启", () => {
    const base: Pick<PluginRecordView, "enabled" | "runtime" | "compatibility"> = {
      enabled: true,
      runtime: "node-child",
      compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] }
    };
    expect(canRestartPlugin(base)).toBe(true);
    expect(canRestartPlugin({ ...base, enabled: false })).toBe(false);
    expect(canRestartPlugin({ ...base, compatibility: { ...base.compatibility, status: "incompatible" } })).toBe(false);
    expect(canRestartPlugin({ ...base, runtime: "declarative" })).toBe(false);
  });

  it("导出调用限定插件的新诊断 RPC；无 pluginId 时导出全部", async () => {
    const request = vi.fn().mockResolvedValue({ schemaVersion: 1, failures: [] });
    await exportPluginDiagnostics("plugin-1", request);
    expect(request).toHaveBeenCalledWith("pluginV2.diagnostics.export", { pluginId: "plugin-1" });
    await exportPluginDiagnostics(undefined, request);
    expect(request).toHaveBeenLastCalledWith("pluginV2.diagnostics.export", {});
  });

  it("冲突、不兼容、缺失服务和扫描诊断在详情中有明确展示", () => {
    const plugin = {
      ...makePlugin(),
      enabled: true,
      runtime: "dsh-child",
      compatibility: {
        status: "incompatible",
        supportedServices: [],
        missingServices: ["private.sessions"],
        unsupportedApis: [],
        reason: "private service"
      },
      diagnostics: [{
        id: "diag-1",
        code: "SCAN_FAILED",
        severity: "error",
        message: "invalid JSON",
        at: 1
      }]
    } as unknown as PluginRecordView;
    expect(canRestartPlugin(plugin)).toBe(false);
    const notes = renderToStaticMarkup(<PluginDiagnosticNotes plugin={plugin} />);
    expect(notes).toContain("private.sessions");
    expect(notes).toContain("SCAN_FAILED: invalid JSON");

    const conflicts = renderToStaticMarkup(<PluginConflictNote conflicts={[{
      key: "tool:echo",
      kind: "tool",
      pluginIds: ["a", "b"],
      resolution: "unresolved",
      message: "echo 重名"
    }]} />);
    expect(conflicts).toContain("发现 1 个同名能力冲突");
    expect(conflicts).toContain("echo 重名");
    expect(renderToStaticMarkup(<PluginConflictNote conflicts={[]} />)).toBe("");
  });
});

describe("插件中心安装表单", () => {
  it("npm 版本摘要解析前不显示确认及下载入口", () => {
    const settings = { connected: true } as SettingsContextValue;
    const html = renderToStaticMarkup(
      <SettingsProvider value={settings}>
        <PluginCenter />
      </SettingsProvider>
    );

    expect(html).toContain("我已核对来源、版本和权限，确认安装");
    expect(html).toContain("导入文件夹");
    expect(html).toContain("选择 zip");
    expect(html).toContain("获取版本与摘要");
    expect(html).not.toContain("下载并安装指定版本");
    expect(html.match(/role="checkbox"/g)).toHaveLength(1);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="false"/);
  });

  it("预设 npm 候选默认进入摘要解析态，不提前勾选确认或暴露未确认安装按钮", () => {
    const html = renderToStaticMarkup(
      <NpmInstallForm
        preset={{ name: "@modelcontextprotocol/server-filesystem", version: "2.6.0", registry: "https://registry.npmmirror.com" }}
        busy={false}
        run={async () => {}}
        request={vi.fn()}
        installed={() => {}}
      />
    );
    expect(html).toContain("正在获取版本与摘要");
    expect(html).not.toContain("下载并安装指定版本");
    expect(html).not.toContain('role="checkbox"');
    expect(html).not.toContain('type="checkbox"');
  });
});

it("does not unregister or delete files when uninstall confirmation is declined", async () => {
  const request = vi.fn().mockResolvedValue(undefined);
  const plugin = makePlugin();
  await expect(removePluginWithConfirmation(plugin, () => false, request)).resolves.toBe(false);
  expect(request).not.toHaveBeenCalled();
  await expect(removePluginWithConfirmation(plugin, () => true, request)).resolves.toBe(true);
  expect(request).toHaveBeenCalledWith("pluginV2.uninstall", { pluginId: plugin.id, deleteFiles: false });
});

it("uninstalls migrated expert packs from the legacy owner instead of the regenerated mirror", async () => {
  const request = vi.fn().mockResolvedValue(undefined);
  const plugin = makePlugin();
  plugin.manifest.metadata = { legacyPluginId: "expert-pack" };
  await removePluginWithConfirmation(plugin, () => true, request);
  expect(request).toHaveBeenCalledWith("plugin.uninstall", { pluginId: "expert-pack" });
});

describe("两个插件入口使用相同的登记回执和授权", () => {
  it("拒绝空或多条安装回执", () => {
    const plugin = makePlugin();
    expect(() => installedRecord({ scanned: [] })).toThrow();
    expect(() => installedRecord({ scanned: [plugin, plugin] })).toThrow();
    expect(installedRecord({ scanned: [plugin] })).toBe(plugin);
  });

  it("告知确切参数和目录，绑定确认版本，并显示引擎的注册失败", async () => {
    const plugin = makePlugin([{ permission: "process.spawn", commands: ["node"] }]);
    plugin.fingerprint = "verified";
    plugin.manifest.metadata = { command: "node", args: ["my server.js", "--stdio"], cwd: "/demo" };
    const approval = vi.fn(() => true);
    const request = vi.fn().mockResolvedValue({ runtimeState: { status: "error", lastError: "registration failed" } });
    await expect(setPluginEnabledWithConfirmation(plugin, true, approval, request)).rejects.toThrow("registration failed");
    expect(approval).toHaveBeenCalledWith(expect.stringContaining('["my server.js","--stdio"]'));
    expect(approval).toHaveBeenCalledWith(expect.stringContaining("/demo"));
    expect(request).toHaveBeenCalledWith("pluginV2.setEnabled", expect.objectContaining({ fingerprint: "verified" }));
  });

  it("显式选择卸载并清理受管文件", async () => {
    const plugin = makePlugin();
    plugin.manifest.metadata = { managed: true };
    const request = vi.fn().mockResolvedValue({});
    await removePluginWithConfirmation(plugin, vi.fn(() => true), request);
    expect(request).toHaveBeenCalledWith("pluginV2.uninstall", { pluginId: plugin.id, deleteFiles: true });
  });
});

it("单项撤销只提交已复核的权限和版本，取消时不发请求", async () => {
  const plugin = makePlugin([{ permission: "process.spawn", commands: ["node"] }]);
  plugin.fingerprint = "confirmed-version";
  const permission = plugin.manifest.permissions[0];
  const request = vi.fn().mockResolvedValue(undefined);
  expect(await decidePluginPermission(plugin, permission, "deny", () => false, request)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  await decidePluginPermission(plugin, permission, "deny", () => true, request);
  expect(request).toHaveBeenCalledWith("pluginV2.setPermissions", {
    pluginId: plugin.id, fingerprint: "confirmed-version", permission: "process.spawn", decision: "deny"
  });
});

it("异步确认必须等待明确同意，取消不写入授权、信任或卸载", async () => {
  const plugin = makePlugin([{ permission: "process.spawn", commands: ["node"] }]);
  plugin.manifest.metadata = { managed: true };
  const request = vi.fn();
  const decline = async () => false;
  await setPluginEnabledWithConfirmation(plugin, true, decline, request);
  await decidePluginPermission(plugin, plugin.manifest.permissions[0], "allow", decline, request);
  await removePluginWithConfirmation(plugin, decline, request);
  expect(request).not.toHaveBeenCalled();
  await removePluginWithConfirmation(plugin, async () => "keep" as const, request);
  expect(request).toHaveBeenCalledWith("pluginV2.uninstall", { pluginId: plugin.id, deleteFiles: false });
});
