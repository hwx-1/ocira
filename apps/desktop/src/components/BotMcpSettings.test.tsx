import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MAINSTREAM_MCP_CATALOG } from "@myagent/protocol-sdk";
import { setLanguage } from "../lib/i18n";
import { BotMcpSettings } from "./BotMcpSettings";
import { DeepLinkInstallDialog } from "./McpReview";
import { filterMainstreamMcp, McpMarketSection } from "./settings/sections/McpMarket";

vi.mock("../lib/daemon-rpc", () => ({
  daemonRpc: {
    request: vi.fn().mockResolvedValue({ servers: [] }),
    onEvent: vi.fn(() => () => {})
  }
}));

describe("BotMcpSettings & Mainstream MCP Market", () => {
  it("renders the mainstream MCP market with circular brand icons and bilingual copy", () => {
    setLanguage("zh");
    const zhHtml = renderToStaticMarkup(
      <McpMarketSection configuredIds={new Set(["figma-remote", "context7"])} onToggle={() => {}} onSelect={() => {}} />
    );
    expect(zhHtml).toContain("主流 MCP 服务");
    expect(zhHtml).toContain('class="oc-extension-grid"');
    expect(zhHtml).toContain('role="switch"');
    expect(zhHtml).toContain('data-mcp-shape="circle"');
    expect(zhHtml).toContain('data-mcp-preset="figma-remote"');
    expect(zhHtml).toContain('data-mcp-preset="github"');
    expect(zhHtml).toContain('data-mcp-preset="notion"');
    expect(zhHtml).toContain('data-mcp-preset="feishu"');
    expect(zhHtml).toContain('data-mcp-preset="amap"');
    expect(zhHtml).toContain('data-configured="true"');
    expect(zhHtml).toContain("已启用");
    expect(zhHtml).toContain("未连接");

    setLanguage("en");
    const enHtml = renderToStaticMarkup(
      <McpMarketSection configuredIds={new Set(["github"])} onToggle={() => {}} onSelect={() => {}} />
    );
    expect(enHtml).toContain("Mainstream MCP Services");
    expect(enHtml).toContain("Enabled");
    expect(enHtml).toContain("Not connected");
    setLanguage("zh");
  });

  it("filters mainstream MCPs by category and multilingual keywords", () => {
    expect(filterMainstreamMcp("", "all")).toHaveLength(MAINSTREAM_MCP_CATALOG.length);
    expect(filterMainstreamMcp("飞书", "all").map((item) => item.id)).toEqual(["feishu"]);
    expect(filterMainstreamMcp("高德", "all").map((item) => item.id)).toEqual(["amap"]);
    expect(filterMainstreamMcp("postgres", "cloud-data").map((item) => item.id)).toEqual(
      expect.arrayContaining(["supabase", "neon", "postgres"])
    );
  });

  it("renders BotMcpSettings cleanly on server", () => {
    setLanguage("zh");
    const html = renderToStaticMarkup(<BotMcpSettings bot={{ id: "bot_1", updatedAt: 1 }} />);
    expect(html).toContain("MCP 工具");
    expect(html).toContain("添加服务");
  });

  it("renders DeepLinkInstallDialog cleanly for HTTP and stdio MCP deep links with fail-closed stdio confirmation", () => {
    setLanguage("zh");
    const httpHtml = renderToStaticMarkup(
      <DeepLinkInstallDialog
        url="ocira://mcp/install?name=Linear&url=https%3A%2F%2Fmcp.linear.app%2Fmcp"
        onClose={() => {}}
      />
    );
    expect(httpHtml).toContain("data-mcp-deeplink-dialog");
    expect(httpHtml).toContain("Linear · http");
    expect(httpHtml).toContain("https://mcp.linear.app/mcp");
    expect(httpHtml).not.toContain('type="checkbox"');

    const stdioConfig = Buffer.from(
      JSON.stringify({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] })
    ).toString("base64");
    const stdioHtml = renderToStaticMarkup(
      <DeepLinkInstallDialog
        url={`cursor://anysphere.cursor-deeplink/mcp/install?name=LocalFS&config=${encodeURIComponent(stdioConfig)}`}
        onClose={() => {}}
      />
    );
    expect(stdioHtml).toContain("LocalFS · stdio");
    expect(stdioHtml).toContain('type="checkbox"');
    expect(stdioHtml).toMatch(/<button[^>]*disabled=""[^>]*>确认安装/);
  });
});
