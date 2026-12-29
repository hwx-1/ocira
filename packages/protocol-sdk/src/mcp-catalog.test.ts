import { describe, expect, it } from "vitest";
import {
  findMainstreamMcpById,
  MAINSTREAM_MCP_CATALOG,
  matchMainstreamMcpServer,
  MCP_CATALOG_CATEGORIES,
  mcpCatalogSaveInput,
  mcpCatalogTargetText
} from "./mcp-catalog.js";

describe("MAINSTREAM_MCP_CATALOG", () => {
  it("contains unique, valid, secret-free mainstream MCP definitions across every category", () => {
    const ids = new Set<string>();
    const coveredCategories = new Set<string>();
    expect(MAINSTREAM_MCP_CATALOG.length).toBeGreaterThanOrEqual(30);

    for (const entry of MAINSTREAM_MCP_CATALOG) {
      expect(ids.has(entry.id), `duplicate id ${entry.id}`).toBe(false);
      ids.add(entry.id);
      coveredCategories.add(entry.category);
      expect(entry.brand.length).toBeGreaterThan(0);
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.nameZh.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.descriptionZh.length).toBeGreaterThan(0);
      expect(entry.grantSummary.length).toBeGreaterThan(0);
      expect(entry.docsUrl).toMatch(/^https:\/\//);

      if (entry.transport === "http") {
        expect(entry.url).toMatch(/^https?:\/\/[^/\s@:#?]+(?::\d+)?(?:\/[^#\s]*)?$/);
        expect(entry.url).not.toContain("#");
        expect(entry.url).not.toMatch(/\/\/[^/]*@/);
      } else {
        expect(entry.command).toBeTruthy();
        expect(Array.isArray(entry.args) && entry.args.length > 0).toBe(true);
      }

      const serialized = mcpCatalogTargetText(entry);
      expect(serialized).not.toMatch(/\b(sk-|ghp_|xox[baprs]-|AKIA|Bearer\s)/i);
      const saveInput = mcpCatalogSaveInput(entry, "bot_1");
      expect(saveInput.botId).toBe("bot_1");
      expect(saveInput.enabled).toBe(true);
    }

    for (const category of MCP_CATALOG_CATEGORIES) {
      expect(coveredCategories.has(category), `missing category ${category}`).toBe(true);
    }
  });

  it("matches configured servers back to mainstream catalog entries by host, package, or name", () => {
    expect(findMainstreamMcpById("figma-remote")?.name).toBe("Figma");
    expect(
      matchMainstreamMcpServer({
        name: "My Figma",
        args: ["-y", "mcp-remote@0.1.38", "https://mcp.figma.com/mcp"]
      })?.id
    ).toBe("figma-remote");
    expect(
      matchMainstreamMcpServer({
        name: "Local Figma",
        url: "http://127.0.0.1:3845/mcp"
      })?.id
    ).toBe("figma-desktop");
    expect(
      matchMainstreamMcpServer({
        name: "docs",
        url: "https://mcp.context7.com/mcp"
      })?.id
    ).toBe("context7");
    expect(
      matchMainstreamMcpServer({
        name: "browser",
        packageName: "@playwright/mcp"
      })?.id
    ).toBe("playwright");
    expect(
      matchMainstreamMcpServer({
        name: "Notion Workspace"
      })?.id
    ).toBe("notion");
    expect(matchMainstreamMcpServer({ name: "custom-internal-tool" })).toBeUndefined();
  });
});
