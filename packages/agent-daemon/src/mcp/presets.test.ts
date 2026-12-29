import { describe, expect, it } from "vitest";
import {
  detectRequestedMcpPresets,
  hasConfiguredMcpPreset,
  MCP_GRANT_PRESETS,
  MCP_GRANT_PRESET_KEYS,
  mcpPresetDetail,
  mcpPresetSaveInput,
  mentionsAnyMcpIntent,
  needsFigmaMcpGrant
} from "./presets.js";

describe("mainstream MCP grant presets", () => {
  it("exposes Figma and all auto-grantable mainstream presets cleanly", () => {
    expect(MCP_GRANT_PRESET_KEYS).toContain("figma-remote");
    expect(MCP_GRANT_PRESET_KEYS).toContain("figma-desktop");
    expect(MCP_GRANT_PRESET_KEYS).toContain("notion");
    expect(MCP_GRANT_PRESET_KEYS).toContain("linear");
    expect(MCP_GRANT_PRESET_KEYS).toContain("supabase");
    expect(MCP_GRANT_PRESET_KEYS).toContain("context7");
    expect(MCP_GRANT_PRESET_KEYS).toContain("deepwiki");
    expect(MCP_GRANT_PRESET_KEYS).toContain("playwright");
    expect(MCP_GRANT_PRESET_KEYS).toContain("chrome-devtools");
    expect(MCP_GRANT_PRESET_KEYS).toContain("stripe");
    expect(MCP_GRANT_PRESET_KEYS).toContain("cloudflare");
    expect(MCP_GRANT_PRESET_KEYS).toContain("vercel");
    expect(MCP_GRANT_PRESET_KEYS).toContain("sentry");
    expect(MCP_GRANT_PRESET_KEYS).toContain("atlassian");
    expect(MCP_GRANT_PRESET_KEYS).toContain("canva");
    expect(MCP_GRANT_PRESET_KEYS).toContain("neon");

    for (const key of MCP_GRANT_PRESET_KEYS) {
      const preset = MCP_GRANT_PRESETS[key];
      expect(preset.name.length).toBeGreaterThan(0);
      expect(mcpPresetDetail(preset).length).toBeGreaterThan(0);
      const save = mcpPresetSaveInput(preset, "bot-1");
      expect(save.name).toBe(preset.name);
      expect(save.enabled).toBe(true);
    }
  });

  it("detects requested mainstream MCPs without false positives on casual chats", () => {
    expect(detectRequestedMcpPresets("你好，帮我写一段文案", [], [])).toEqual([]);
    expect(detectRequestedMcpPresets("Explain how memory works in JavaScript", [], [])).toEqual([]);
    expect(detectRequestedMcpPresets("帮我查一下 react 文档", [], [])).toEqual([]);
    expect(mentionsAnyMcpIntent("你好")).toBe(false);

    expect(detectRequestedMcpPresets("用 Figma 设计一套色彩系统", [], [])).toEqual(["figma-remote", "figma-desktop"]);
    expect(needsFigmaMcpGrant("用 Figma 设计一套色彩系统", [], [])).toBe(true);
    expect(detectRequestedMcpPresets("帮我用 Notion MCP 读取项目文档", [], [])).toEqual(["notion"]);
    expect(detectRequestedMcpPresets("请通过 Sentry MCP 查看线上报错", [], [])).toEqual(["sentry"]);
    expect(detectRequestedMcpPresets("用 Context7 查一下 React 19 文档", [], [])).toEqual(["context7"]);
    expect(detectRequestedMcpPresets("用 DeepWiki 分析一下这个开源仓库", [], [])).toEqual(["deepwiki"]);
    expect(detectRequestedMcpPresets("连接 Supabase MCP 和 Linear MCP", [], [])).toEqual(["linear", "supabase"]);
    expect(mentionsAnyMcpIntent("用 Context7 查文档")).toBe(true);
  });

  it("skips presets that are already configured as servers or shared plugin tools", () => {
    const servers = [{ name: "Notion", url: null, args: ["-y", "mcp-remote@0.1.38", "https://mcp.notion.com/mcp"] }];
    expect(hasConfiguredMcpPreset("notion", servers, [])).toBe(true);
    expect(detectRequestedMcpPresets("请用 Notion MCP 搜索笔记", servers, [])).toEqual([]);
    expect(
      detectRequestedMcpPresets("请用 Linear MCP 建单", [], [{ serverName: "linear", name: "create_issue" }])
    ).toEqual([]);
  });
});
