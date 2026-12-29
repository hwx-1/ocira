import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MAINSTREAM_MCP_CATALOG } from "@myagent/protocol-sdk";
import { McpBrandIcon, resolveMcpBrandId } from "./McpIcon";

describe("McpBrandIcon", () => {
  it("resolves every catalog entry to its circular brand icon without leaking private URLs", () => {
    for (const entry of MAINSTREAM_MCP_CATALOG) {
      const html = renderToStaticMarkup(
        <McpBrandIcon
          brand={entry.brand}
          id={entry.id}
          name={entry.name}
          url={entry.url}
          args={entry.args}
          packageName={entry.npmPackage}
          size={40}
        />
      );
      expect(html).toContain(`data-mcp-brand="${entry.brand}"`);
      expect(html).toContain('data-mcp-shape="circle"');
      expect(html).toContain("oc-mcp-icon");
      expect(html).toContain("<svg");
    }
  });

  it("matches custom server names, remote URLs, and npm packages locally", () => {
    expect(resolveMcpBrandId({ name: "My Figma", args: ["-y", "mcp-remote@0.1.38", "https://mcp.figma.com/mcp"] })).toBe("figma");
    expect(resolveMcpBrandId({ name: "Docs", url: "https://mcp.context7.com/mcp" })).toBe("context7");
    expect(resolveMcpBrandId({ name: "团队飞书文档", packageName: "@larksuiteoapi/lark-mcp" })).toBe("feishu");
    expect(resolveMcpBrandId({ name: "高德导航", packageName: "@amap/amap-maps-mcp-server" })).toBe("amap");
    expect(resolveMcpBrandId({ name: "Private Docker Host" })).toBe("docker");
    expect(resolveMcpBrandId({ name: "Unrecognized Corp MCP" })).toBe("mcp");

    const html = renderToStaticMarkup(
      <McpBrandIcon name="Private Notion" url="https://mcp.notion.com/mcp" size={32} />
    );
    expect(html).toContain('data-mcp-brand="notion"');
    expect(html).not.toContain("mcp.notion.com");
  });
});
