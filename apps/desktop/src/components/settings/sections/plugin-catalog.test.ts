import { describe, expect, it } from "vitest";
import { buildCatalog, emptyCatalog, matchesCategory, pluginStatus, searchCatalog, type PluginCatalog } from "./plugin-catalog";

type RecordEntry = PluginCatalog["plugins"][number];
function plugin(patch: Partial<RecordEntry> = {}): RecordEntry {
  return { id: "tools", name: "界面检查", description: "核对设计稿", enabled: true, trusted: true,
    runtime: "mcp-stdio", manifestId: "example/ui", manifest: { kinds: ["mcp-server", "skill"], metadata: { skillName: "inspect" } },
    status: "enabled", source: { root: "/ui" }, compatibility: { status: "compatible" },
    runtimeState: { status: "running", toolIds: ["get_design_context"] }, diagnostics: [], ...patch
  } as RecordEntry;
}

describe("extensions shared by Settings and Plugins", () => {
  it("keeps one identity across the Skills, MCP and runtime filters", () => {
    const rows = buildCatalog({ ...emptyCatalog, plugins: [plugin()] }, {});
    expect(rows).toHaveLength(1);
    expect(rows[0].categories).toEqual(["skill", "mcp", "runtime"]);
    expect(matchesCategory(rows[0], "attention")).toBe(false);
    expect(searchCatalog(rows, "界面  MCP DESIGN")).toEqual(rows);
    expect(searchCatalog(rows, "界面 missing")).toEqual([]);
  });

  it("deduplicates a packaged skill while preserving namesakes in separate directories", () => {
    const skills = ["/ui", "/project", "/third"].map((rootDir, index) => ({
      rootDir, filePath: rootDir + "/SKILL.md", id: String(index), name: "inspect", description: "Check project"
    })) as PluginCatalog["skills"];
    const rows = buildCatalog({ ...emptyCatalog, plugins: [plugin()], skills }, {});
    expect(rows.map(item => item.id)).toEqual(["plugin:tools", "skill:1", "skill:2"]);
  });

  it("surfaces unavailable tools before showing the last running state", () => {
    expect(pluginStatus(plugin({ trusted: false, projectPath: "/repo" }))).toBe("untrusted");
    expect(pluginStatus(plugin({ status: "awaiting-approval" }))).toBe("awaiting-approval");
    expect(pluginStatus(plugin(), true)).toBe("review");
    expect(pluginStatus(plugin({ status: "incompatible" }))).toBe("incompatible");
    const rows = buildCatalog({ ...emptyCatalog, plugins: [plugin({ status: "error" })],
      builtins: [{ name: "tools", provides: [], status: "failed", inject: [] }] }, {});
    expect(rows.filter(item => matchesCategory(item, "attention"))).toHaveLength(2);
  });

  it("includes configured user MCP servers under the MCP category with matched mainstream metadata", () => {
    const rows = buildCatalog({
      ...emptyCatalog,
      userMcp: [{
        id: "bmcp_notion01",
        name: "Notion",
        transport: "stdio",
        command: "npx",
        args: ["-y", "mcp-remote@0.1.38", "https://mcp.notion.com/mcp"],
        url: null,
        enabled: true,
        createdAt: 1,
        updatedAt: 1
      }]
    }, {});
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("user-mcp");
    expect(rows[0].categories).toEqual(["mcp"]);
    expect(rows[0].type === "user-mcp" ? rows[0].preset?.id : undefined).toBe("notion");
    expect(searchCatalog(rows, "知识库")).toHaveLength(1);
  });

  it("reflects live runtime connection state and errors on user MCP rows", () => {
    const rows = buildCatalog({
      ...emptyCatalog,
      userMcp: [
        {
          id: "bmcp_figma",
          name: "Figma",
          transport: "http",
          command: null,
          args: [],
          url: "https://mcp.figma.com/mcp",
          enabled: true,
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: "bmcp_broken",
          name: "Broken MCP",
          transport: "http",
          command: null,
          args: [],
          url: "https://broken.example/mcp",
          enabled: true,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      userMcpRuntime: {
        bmcp_figma: { state: "connected", toolCount: 14, tools: ["use_figma"], updatedAt: 2 },
        bmcp_broken: { state: "error", lastError: "HTTP 502", updatedAt: 2 }
      }
    }, {});
    expect(rows[0].status).toBe("running");
    expect(rows[0].categories).toEqual(["mcp"]);
    expect(rows[1].status).toBe("error");
    expect(rows[1].categories).toEqual(["mcp", "attention"]);
  });
});
