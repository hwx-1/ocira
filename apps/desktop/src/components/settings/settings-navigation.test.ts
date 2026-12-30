import { describe, expect, it } from "vitest";
import { findSettings, moveSetting, resolveSettingRoute } from "./settings-navigation";
import { settingAliases, settingDestination } from "./settings-shell-i18n";

const registry = [
  { id: "general", label: "常规", aliases: settingAliases("general") },
  { id: "appearance", label: "外观", aliases: settingAliases("appearance") },
  { id: "import", label: "导入", aliases: settingAliases("import") },
  { id: "configuration", label: "配置", aliases: settingAliases("configuration") },
  { id: "archivedChats", label: "已归档会话", aliases: settingAliases("archivedChats") },
  { id: "personalization", label: "个性化", aliases: settingAliases("personalization") }
];

describe("settings routing and search", () => {
  it("uses exact titles before aliases while preserving registry order without a query", () => {
    expect(findSettings(registry, "")).toEqual(registry.map(item => item.id));
    expect(findSettings(registry, " 导入 ")[0]).toBe("import");
    expect(findSettings(registry, "archivedChats")[0]).toBe("archivedChats");
    expect(findSettings(registry, "not found")).toEqual([]);
  });
  it("finds an actual route by bilingual and normalized terms", () => {
    expect(findSettings(registry, "项目聊天备份")[0]).toBe("import");
    expect(findSettings(registry, "ＤＡＲＫ mode")[0]).toBe("appearance");
    expect(findSettings(registry, "memory 置顶")[0]).toBe("personalization");
    expect(findSettings(registry, "配置 JSON")[0]).toBe("configuration");
  });
  it.each([
    ["终端", "general", "files"],
    ["完全访问", "general", "permissions"],
    ["屏幕录制", "computerUse", "system"],
    ["Bundle ID", "computerUse", "apps"],
    ["ＭＣＰ", "plugins", "mcp"],
    ["审批", "configuration", "approval"],
    ["网站访问权限", "browser", "permissions"],
    [" ＤＩＡＧＮＯＳＴＩＣＳ ", "configuration", "diagnostics"],
    ["自定义配色", "appearance", "colors"],
    ["词典", "voice", "dictionary"],
    ["远程权限", "connection", "permissions"],
    ["归档任务", "archivedChats", "tasks"],
    ["按入口", "usage", "bySource"]
  ])("opens the correct subpage for %s", (query, id, tab) => {
    expect(findSettings([{ id, label: id, aliases: settingAliases(id) }], query)).toEqual([id]);
    expect(settingDestination(id, query)?.tab).toBe(tab);
    expect(settingDestination(id, "")).toBeUndefined();
  });
  it("keeps previous section names searchable", () => {
    for (const [id, query] of [["general", "一般"], ["configuration", "构成"], ["profile", "使用简介"]]) {
      expect(findSettings([{ id, label: id, aliases: settingAliases(id) }], query)).toEqual([id]);
    }
  });
  it("rejects unknown external routes and bounds keyboard navigation", () => {
    const ids = ["general", "appearance", "import"] as const;
    expect(resolveSettingRoute("made-up", ids, "general")).toBe("general");
    expect(resolveSettingRoute("import", ids, "general")).toBe("import");
    expect(moveSetting(ids, null, "ArrowDown")).toBe("general");
    expect(moveSetting(ids, null, "ArrowUp")).toBe("import");
    expect(moveSetting(ids, "general", "ArrowUp")).toBe("general");
    expect(moveSetting(ids, "import", "Home")).toBe("general");
    expect(moveSetting(ids, "appearance", "ArrowDown")).toBe("import");
    expect(moveSetting<string>([], null, "End")).toBeUndefined();
  });
});
