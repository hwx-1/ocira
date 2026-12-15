import { describe, expect, it } from "vitest";
import { findSettings, moveSetting, resolveSettingRoute } from "./settings-navigation";
import { settingAliases } from "./settings-shell-i18n";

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
