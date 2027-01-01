import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMainstreamMcpById } from "@myagent/protocol-sdk";
import { setLanguage } from "../../../lib/i18n";
import { McpMarketSection, McpPresetSetup } from "./McpMarket";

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
    expect(html).toContain("一键浏览器授权并连接");
    expect(html).toContain("只读模式");
    expect(html).toContain("打开设置");
    expect(html).toContain("高级配置");
    expect(html).toContain("oc-mcp-segments");
    expect(html).not.toContain("team-segments");
  });

  it("需凭证预设直接呈现精简凭证输入与保存并自动连接主按钮", () => {
    const github = findMainstreamMcpById("github")!;
    const html = renderToStaticMarkup(
      <McpPresetSetup
        entry={github}
        busy={false}
        run={vi.fn()}
        request={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(html).toContain("保存并自动连接");
    expect(html).toContain("GitHub 个人访问令牌 PAT");
  });

  it("McpReview 审批弹窗与 OAuth 浮条层级高于插件中心模态框（z-190）", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../McpReview.tsx"), "utf8");
    expect(src).toContain("z-[240]");
    expect(src).toContain("z-[245]");
    expect(src).not.toContain("z-[110]");
    expect(src).not.toContain("z-[115]");
  });
});
