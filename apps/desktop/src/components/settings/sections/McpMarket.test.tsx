import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMainstreamMcpById } from "@myagent/protocol-sdk";
import { setLanguage } from "../../../lib/i18n";
import { McpMarketSection, McpPresetSetup } from "./McpMarket";
import { ExternalMcpImportSection, SmartMcpImportBox } from "./SmartMcpImport";

afterEach(() => {
  setLanguage("zh");
});

describe("统一开关卡片式 MCP 市场与自动连接", () => {
  it("所有主流 MCP 均以与插件列表一致的开关卡片形态呈现，并支持隐藏已接入项去重", () => {
    const html = renderToStaticMarkup(
      <McpMarketSection
        configuredIds={new Set(["figma-remote"])}
        hiddenIds={new Set(["figma-remote"])}
        userMcpByPreset={new Map()}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    );
    expect(html).toContain('class="oc-extension-grid"');
    expect(html).toContain('class="oc-extension-open"');
    expect(html).toContain('role="switch"');
    expect(html).toContain("未连接");
    expect(html).not.toContain('data-mcp-preset="figma-remote"');
    expect(html).toContain('data-mcp-preset="linear"');
    expect(html).toContain('data-mcp-preset="context7"');
  });

  it("在卡片中展示实时连接中、已连接工具数与异常状态", () => {
    const server = {
      id: "bmcp_linear",
      name: "Linear",
      transport: "http" as const,
      command: null,
      args: [],
      url: "https://mcp.linear.app/mcp",
      enabled: true,
      createdAt: 1,
      updatedAt: 1
    };
    const html = renderToStaticMarkup(
      <McpMarketSection
        query="Linear"
        configuredIds={new Set(["linear"])}
        userMcpByPreset={new Map([["linear", server]])}
        userMcpRuntime={{ bmcp_linear: { state: "connected", toolCount: 9, updatedAt: 2 } }}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    );
    expect(html).toContain("运行中");
    expect(html).toContain("9 个工具");
    expect(html).toContain('aria-checked="true"');
  });

  it("OAuth 预设默认收起底层协议与地址表单，并在存在策略阻断时直接展示原因与设置入口", () => {
    const figma = findMainstreamMcpById("figma-remote")!;
    const html = renderToStaticMarkup(
      <McpPresetSetup
        entry={figma}
        busy={false}
        blocker="read-only"
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
        onToggle={vi.fn()}
      />
    );
    expect(html).toContain("一键自动授权并连接");
    expect(html).toContain("只读模式");
    expect(html).toContain("打开设置");
    expect(html).toContain("高级配置");
    expect(html).toContain("oc-mcp-segments");
    expect(html).not.toContain("team-segments");
  });

  it("GitHub 升级为全自动授权并隐藏手动 PAT 表单，需凭证预设默认提供一键自动检测并连接", () => {
    const github = findMainstreamMcpById("github")!;
    const ghHtml = renderToStaticMarkup(
      <McpPresetSetup
        entry={github}
        busy={false}
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(ghHtml).toContain("一键自动授权并连接");
    expect(ghHtml).not.toContain("GitHub 个人访问令牌 PAT（ghp_");

    const feishu = findMainstreamMcpById("feishu")!;
    const feishuHtml = renderToStaticMarkup(
      <McpPresetSetup
        entry={feishu}
        busy={false}
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(feishuHtml).toContain("一键自动检测并连接");
    expect(feishuHtml).toContain("手动凭证备选");
  });

  it("McpReview 审批弹窗与 OAuth 浮条层级高于插件中心模态框（z-190），并支持细粒度授权与设备码登录", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../McpReview.tsx"), "utf8");
    expect(src).toContain("z-[240]");
    expect(src).toContain("z-[245]");
    expect(src).not.toContain("z-[110]");
    expect(src).not.toContain("z-[115]");
    expect(src).toContain("server-readonly");
    expect(src).toContain("mcp.oauth.device_code");
  });

  it("声明式 configFields 与零参数智能粘贴/外部编辑器同步组件可正常渲染", () => {
    const fsPreset = findMainstreamMcpById("filesystem")!;
    const presetHtml = renderToStaticMarkup(
      <McpPresetSetup
        entry={fsPreset}
        busy={false}
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(presetHtml).toContain("data-mcp-config-fields");
    expect(presetHtml).toContain("授权访问目录");

    const github = findMainstreamMcpById("github")!;
    const ghHtml = renderToStaticMarkup(
      <McpPresetSetup
        entry={github}
        busy={false}
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(ghHtml).toContain("浏览器设备码登录");

    const importHtml = renderToStaticMarkup(<SmartMcpImportBox request={vi.fn()} />);
    expect(importHtml).toContain("零参数智能粘贴导入");
    expect(importHtml).toContain("Codex config.toml");

    const syncHtml = renderToStaticMarkup(<ExternalMcpImportSection request={vi.fn()} />);
    expect(syncHtml).toContain("从其他 AI 编辑器一键同步 MCP");
    expect(syncHtml).toContain("Antigravity");

    // TaskThread renders dedicated MCP tool label + granular task scope buttons
    const taskThreadSrc = fs.readFileSync(path.join(import.meta.dirname, "../../TaskThread.tsx"), "utf8");
    expect(taskThreadSrc).toContain("MCP 工具请求");
    expect(taskThreadSrc).toContain("本任务允许该服务只读");
    expect(taskThreadSrc).toContain("本任务允许该工具");

    // PluginResolve auto-detects smart MCP paste and auto-enables installed plugins
    const resolveSrc = fs.readFileSync(path.join(import.meta.dirname, "./PluginResolve.tsx"), "utf8");
    expect(resolveSrc).toContain("parseSmartMcpInput");
    expect(resolveSrc).toContain("autoEnable: true");
  });
});
