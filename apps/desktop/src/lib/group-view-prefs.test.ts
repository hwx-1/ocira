import { describe, expect, it } from "vitest";
import {
  loadGroupListCollapsed,
  loadLastGroupId,
  resolveInitialGroupId,
  saveGroupListCollapsed,
  saveLastGroupId,
  type PrefsStorage
} from "./group-view-prefs";

function memoryStorage(initial: Record<string, string> = {}): PrefsStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key)
  };
}

function brokenStorage(): PrefsStorage {
  return {
    getItem: () => {
      throw new Error("storage disabled");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
    removeItem: () => {
      throw new Error("storage disabled");
    }
  };
}

describe("群聊页视图偏好持久化", () => {
  it("记住上次打开的群聊，再进入时回到它", () => {
    const storage = memoryStorage();
    expect(loadLastGroupId("u1", storage)).toBeNull();
    saveLastGroupId("g-2", "u1", storage);
    expect(loadLastGroupId("u1", storage)).toBe("g-2");
  });

  it("上次群聊已删除时回退列表第一项，列表为空返回 null", () => {
    expect(resolveInitialGroupId(["g-1", "g-2"], "g-2")).toBe("g-2");
    expect(resolveInitialGroupId(["g-1", "g-2"], "g-deleted")).toBe("g-1");
    expect(resolveInitialGroupId(["g-1", "g-2"], null)).toBe("g-1");
    expect(resolveInitialGroupId([], "g-1")).toBeNull();
  });

  it("记忆键固定为 myagent.desktop.activeGroupId，有账号时追加作用域后缀", () => {
    const storage = memoryStorage();
    saveLastGroupId("g-2", "u1", storage);
    expect(storage.getItem("myagent.desktop.activeGroupId:u1")).toBe("g-2");
    saveLastGroupId("g-3", null, storage);
    expect(storage.getItem("myagent.desktop.activeGroupId")).toBe("g-3");
    saveLastGroupId(null, "u1", storage);
    expect(storage.getItem("myagent.desktop.activeGroupId:u1")).toBeNull();
  });

  it("账号之间互相隔离，不串用上次群聊", () => {
    const storage = memoryStorage();
    saveLastGroupId("g-a", "u1", storage);
    saveLastGroupId("g-b", "u2", storage);
    expect(loadLastGroupId("u1", storage)).toBe("g-a");
    expect(loadLastGroupId("u2", storage)).toBe("g-b");
    expect(loadLastGroupId(null, storage)).toBeNull();
  });

  it("清掉记录后回退到列表第一项", () => {
    const storage = memoryStorage();
    saveLastGroupId("g-2", "u1", storage);
    saveLastGroupId(null, "u1", storage);
    expect(loadLastGroupId("u1", storage)).toBeNull();
    expect(resolveInitialGroupId(["g-1", "g-2"], loadLastGroupId("u1", storage))).toBe("g-1");
  });

  it("折叠态默认未设置（由界面按展开处理），手动切换后记住并持久化", () => {
    const storage = memoryStorage();
    expect(loadGroupListCollapsed("u1", storage)).toBeNull();
    saveGroupListCollapsed(true, "u1", storage);
    expect(loadGroupListCollapsed("u1", storage)).toBe(true);
    saveGroupListCollapsed(false, "u1", storage);
    expect(loadGroupListCollapsed("u1", storage)).toBe(false);
  });

  it("折叠态按账号隔离，并兼容升级前无作用域的旧记录", () => {
    const storage = memoryStorage({ "myagent.desktop.groupListCollapsed": "1" });
    // 旧记录只在当前账号没有新记录时沿用
    expect(loadGroupListCollapsed("u1", storage)).toBe(true);
    saveGroupListCollapsed(false, "u1", storage);
    expect(loadGroupListCollapsed("u1", storage)).toBe(false);
    // 另一个账号仍沿用旧记录，不会读到 u1 的选择
    expect(loadGroupListCollapsed("u2", storage)).toBe(true);
  });

  it("存储不可用时不抛错，退化为无记忆", () => {
    const storage = brokenStorage();
    expect(loadLastGroupId("u1", storage)).toBeNull();
    expect(loadGroupListCollapsed("u1", storage)).toBeNull();
    expect(() => saveLastGroupId("g-1", "u1", storage)).not.toThrow();
    expect(() => saveGroupListCollapsed(true, "u1", storage)).not.toThrow();
  });
});
