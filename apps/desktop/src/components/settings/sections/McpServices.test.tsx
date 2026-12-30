import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { figmaConnectionKind, MAINSTREAM_MCP_BY_ID } from "@myagent/protocol-sdk";
import { setLanguage } from "../../../lib/i18n";
import { McpServices, McpPolicyNotice } from "./McpServices";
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

  it("keeps revocation available while paused without recommending an unavailable approval policy", () => {
    expect(view(true)).not.toContain("修复连接");
    expect(view(true)).toMatch(/role="switch" aria-checked="true" aria-label="Figma" class=/);
    const policy = renderToStaticMarkup(<McpPolicyNotice blocker="never" fullAccess/>);
    expect(policy).toContain("全部询问");
    expect(policy).not.toContain("按风险");
    setLanguage("en");
    expect(renderToStaticMarkup(<McpPolicyNotice blocker="offline"/>)).toContain("Network settings");
  });
});
