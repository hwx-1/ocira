import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { figmaConnectionKind, MAINSTREAM_MCP_BY_ID, resolveEngineSettings } from "@myagent/protocol-sdk";
import { setLanguage } from "../../../lib/i18n";
import { SettingsProvider, type SettingsContextValue } from "../context";
import { McpServices, McpPolicyNotice } from "./McpServices";
import { ApprovalOptions, McpApprovalOptions } from "./PermissionOptions";
import { ConfigurationSection } from "./ConfigurationSection";
import { mcpIssue, mcpTargetLabel } from "./mcp-present";
import { buildCatalog, emptyCatalog } from "./plugin-catalog";

const remote = MAINSTREAM_MCP_BY_ID["figma-remote"];
const server = { id: "example", name: "Figma", url: remote.url, transport: "http" as const, enabled: true, updatedAt: 1, createdAt: 0 };
const message = "Figma 拒绝了动态 OAuth 注册 (HTTP 403) Authorization: Bearer secret-detail";
const rows = buildCatalog({
  ...emptyCatalog, userMcp: [server],
  userMcpRuntime: { example: { state: "error", lastError: message, updatedAt: 1 } }
}, {});
const ignore = () => {};
const view = (blocked = false) => renderToStaticMarkup(<McpServices rows={rows} query="" configured={new Set(["figma-remote"])}
  connecting={new Set()} busy={false} blocked={blocked} supportRepair onOpen={ignore} onConnect={ignore}
  onInspect={ignore} onToggle={ignore} onRepair={ignore}/>);

afterEach(() => setLanguage("zh"));

describe("MCP presentation", () => {
  it("links the repair action to an actual Figma endpoint and never embeds raw messages", () => {
    const html = view();
    expect(html).toContain("自动授权失败");
    expect(html).toContain("修复连接");
    expect(html).not.toContain("secret-detail");
    expect(html.match(/data-preset=/g)).toHaveLength(8);
    expect(html).not.toContain('data-preset="figma-remote"');
    const diagnostic = mcpIssue(message, false, server);
    expect(diagnostic.detail).toContain("HTTP 403");
    expect(JSON.stringify(diagnostic)).not.toContain("secret-detail");
    expect(mcpIssue("HTTP 429", true).title).toEqual("Rate limited");
    expect(figmaConnectionKind(server)).toBe("figma-remote");
    for (const url of [remote.url + "?token=secret-detail", "https://mcp.figma.com.example/mcp",
      "http://localhost:3845/mcp", "http://127.0.0.1:3845/mcp#other"]) {
      expect(figmaConnectionKind({ ...server, url })).toBeUndefined();
      expect(mcpTargetLabel({ ...server, url })).not.toContain("secret-detail");
    }
  });

  it("keeps revocation available while paused and only shows sandbox/network blockers", () => {
    expect(view(true)).not.toContain("修复连接");
    expect(view(true)).toMatch(/role="switch" aria-checked="true" aria-label="Figma" class=/);
    const readOnlyNotice = renderToStaticMarkup(<McpPolicyNotice blocker="read-only"/>);
    expect(readOnlyNotice).toContain("只读模式");
    expect(readOnlyNotice).toContain("查看权限设置");
    expect(readOnlyNotice).not.toContain("从不询问");
    setLanguage("en");
    expect(renderToStaticMarkup(<McpPolicyNotice blocker="offline"/>)).toContain("Network settings");
  });

  it("clarifies in ApprovalOptions that Never ask does not pause MCP connections and renders independent McpApprovalOptions", () => {
    const makeContext = (overrides: Parameters<typeof resolveEngineSettings>[0]) => {
      const settings = resolveEngineSettings(overrides);
      return {
        daemon: {
          settings,
          overrides: {},
          defaults: settings,
          path: "",
          connected: true,
          loading: false,
          saving: false,
          ready: true,
          error: null,
          refresh: async () => {},
          update: async () => {},
          reset: async () => {}
        },
        prefs: {} as SettingsContextValue["prefs"],
        updatePrefs: () => {},
        connected: true,
        overview: null,
        session: null,
        onRefreshLocal: () => {},
        onManageModels: () => {},
        onLogout: () => {},
        onOpenWeb: () => {},
        onNavigate: () => {}
      } satisfies SettingsContextValue;
    };

    const askCtx = makeContext({ sandbox: { mode: "full-access" }, approval: { policy: "never", mcpApproval: "ask" } });
    const zhHtml = renderToStaticMarkup(
      <SettingsProvider value={askCtx}>
        <ApprovalOptions disabled={false} onChange={() => {}} />
        <McpApprovalOptions disabled={false} onChange={() => {}} />
      </SettingsProvider>
    );
    expect(zhHtml).toContain("不会暂停 MCP 连接");
    expect(zhHtml).toContain("直接拒绝");
    expect(zhHtml).not.toContain("」会暂停 MCP 连接");
    expect(zhHtml).not.toContain("返回插件");
    expect(zhHtml).toContain("MCP 工具审批");
    expect(zhHtml).toContain("每次询问");
    expect(zhHtml).toContain("只读工具自动允许");
    expect(zhHtml).toContain("全部自动允许");
    expect(zhHtml).toContain("连接握手与工具列表拉取独立于审批");

    const roCtx = makeContext({ sandbox: { mode: "full-access" }, approval: { policy: "never", mcpApproval: "read-only" } });
    const roHtml = renderToStaticMarkup(
      <SettingsProvider value={roCtx}>
        <ApprovalOptions disabled={false} onChange={() => {}} />
      </SettingsProvider>
    );
    expect(roHtml).toContain("只读 MCP 工具自动执行");

    const autoCtx = makeContext({ sandbox: { mode: "full-access" }, approval: { policy: "never", mcpApproval: "auto" } });
    const configHtml = renderToStaticMarkup(
      <SettingsProvider value={autoCtx}>
        <ConfigurationSection />
      </SettingsProvider>
    );
    expect(configHtml).toContain("全部自动允许");
    expect(configHtml).toContain('aria-pressed="true"');

    setLanguage("en");
    const enHtml = renderToStaticMarkup(
      <SettingsProvider value={askCtx}>
        <ApprovalOptions disabled={false} onChange={() => {}} />
        <McpApprovalOptions disabled={false} onChange={() => {}} />
      </SettingsProvider>
    );
    expect(enHtml).toContain("does not pause MCP connections");
    expect(enHtml).toContain("denied without prompting");
    expect(enHtml).not.toContain("Never ask pauses MCP connections");
    expect(enHtml).toContain("MCP tool approval");
    expect(enHtml).toContain("Auto-allow read-only tools");
    expect(enHtml).toContain("Auto-allow all tools");
  });
});
