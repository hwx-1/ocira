import { describe, expect, it } from "vitest";
import {
  clearGroupSelection,
  groupSelectionKey,
  loadGroupSelection,
  resolveInitialGroupId,
  saveGroupSelection,
  type GroupSelectionStorage
} from "./group-selection-memory";

function memoryStorage(): GroupSelectionStorage & { dump: () => Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    dump: () => Object.fromEntries(data)
  };
}

const groups = [
  { id: "g1", projectPath: "/repo/a" },
  { id: "g2", projectPath: "/repo/a" },
  { id: "g3", projectPath: "/repo/b" }
];

describe("群聊「上次打开」记忆", () => {
  it("保存后可读回，并写入群的所属工作区", () => {
    const storage = memoryStorage();
    saveGroupSelection({ accountId: "u1", groupId: "g2", workspace: "/repo/a" }, storage);
    expect(loadGroupSelection("u1", storage)).toEqual({ groupId: "g2", workspace: "/repo/a" });
  });

  it("按账号隔离：不同账号的键与记忆互不影响", () => {
    const storage = memoryStorage();
    saveGroupSelection({ accountId: "u1", groupId: "g2", workspace: "/repo/a" }, storage);
    saveGroupSelection({ accountId: "u2", groupId: "g3", workspace: "/repo/b" }, storage);
    expect(groupSelectionKey("u1")).not.toBe(groupSelectionKey("u2"));
    expect(loadGroupSelection("u1", storage)?.groupId).toBe("g2");
    expect(loadGroupSelection("u2", storage)?.groupId).toBe("g3");
    clearGroupSelection("u1", storage);
    expect(loadGroupSelection("u1", storage)).toBeNull();
    expect(loadGroupSelection("u2", storage)?.groupId).toBe("g3");
  });

  it("未登录（无账号标识）走独立降级档，不污染账号档", () => {
    const storage = memoryStorage();
    saveGroupSelection({ accountId: null, groupId: "g1", workspace: "/repo/a" }, storage);
    expect(groupSelectionKey(null)).toBe("myagent.desktop.groupSelection");
    expect(loadGroupSelection(null, storage)?.groupId).toBe("g1");
    expect(loadGroupSelection("u1", storage)).toBeNull();
  });

  it("坏数据 / 无存储一律降级为 null，不抛错", () => {
    const storage = memoryStorage();
    storage.setItem(groupSelectionKey("u1"), "{not json");
    expect(loadGroupSelection("u1", storage)).toBeNull();
    storage.setItem(groupSelectionKey("u1"), JSON.stringify({ groupId: "" }));
    expect(loadGroupSelection("u1", storage)).toBeNull();
    expect(loadGroupSelection("u1", null)).toBeNull();
    expect(() => saveGroupSelection({ accountId: "u1", groupId: "", workspace: "" }, null)).not.toThrow();
  });

  it("进入群聊页时：命中记忆直接定位到该群", () => {
    expect(resolveInitialGroupId(groups, { groupId: "g2", workspace: "/repo/a" })).toBe("g2");
  });

  it("上次的群已删除时回退（返回 null，调用方落到列表第一项）", () => {
    expect(resolveInitialGroupId(groups, { groupId: "gone", workspace: "/repo/a" })).toBeNull();
    expect(resolveInitialGroupId(groups, null)).toBeNull();
  });

  it("同一群 id 换了工作区时视为失效，不串用", () => {
    expect(resolveInitialGroupId(groups, { groupId: "g3", workspace: "/repo/a" })).toBeNull();
    expect(resolveInitialGroupId(groups, { groupId: "g3", workspace: "" })).toBe("g3");
  });
});
