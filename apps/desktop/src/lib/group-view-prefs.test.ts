import { describe, expect, it, vi } from "vitest";
import {
  groupViewStorageKey,
  initialChatSidebarCollapsed,
  parseGroupViewPrefs,
  readGroupViewPrefs,
  resolveInitialGroupId,
  writeChatSidebarExpanded,
  writeLastGroupId,
  type GroupViewScope
} from "./group-view-prefs";

/** 验收用例的存储桩：模拟本机 localStorage，并支持「重启」后重新读取同一份数据 */
function stubStorage() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear()
  });
  return values;
}

const groups = [{ id: "g1" }, { id: "g2" }, { id: "g3" }];
const scope: GroupViewScope = { accountId: "u_alice", workspace: "/Users/alice/project" };
const defaultScope: GroupViewScope = { accountId: null, workspace: null };

describe("群聊页视图偏好", () => {
  it("无历史记录进入：默认展开，选中第一项", () => {
    stubStorage();
    expect(initialChatSidebarCollapsed(defaultScope, { narrow: false })).toBe(false);
    const { groupId, stale } = resolveInitialGroupId(groups, readGroupViewPrefs(defaultScope).lastGroupId);
    expect(groupId).toBe("g1");
    expect(stale).toBe(false);
  });

  it("打开 A 后重进：直接定位 A，且保持展开", () => {
    const values = stubStorage();
    expect(writeLastGroupId(scope, "g2")).toBe(true);
    expect(writeLastGroupId(scope, "g2")).toBe(false);
    expect(writeChatSidebarExpanded(scope, true)).toBe(false);
    expect(JSON.parse(values.get(groupViewStorageKey(scope)) ?? "{}")).toMatchObject({
      lastGroupId: "g2",
      chatSidebarExpanded: true
    });
    expect(initialChatSidebarCollapsed(scope, { narrow: false })).toBe(false);
    expect(resolveInitialGroupId(groups, readGroupViewPrefs(scope).lastGroupId).groupId).toBe("g2");
  });

  it("手动收起/展开都被记住，刷新后仍生效", async () => {
    const values = stubStorage();
    writeChatSidebarExpanded(scope, false);
    expect(initialChatSidebarCollapsed(scope, { narrow: false })).toBe(true);
    writeChatSidebarExpanded(scope, true);
    expect(initialChatSidebarCollapsed(scope, { narrow: false })).toBe(false);
    writeChatSidebarExpanded(scope, false);
    // 模拟刷新/重启：同一份 localStorage，重新加载模块后读取
    vi.resetModules();
    const reloaded = await import("./group-view-prefs");
    expect(values.size).toBe(1);
    expect(reloaded.initialChatSidebarCollapsed(scope, { narrow: false })).toBe(true);
    expect(reloaded.readGroupViewPrefs(scope).chatSidebarExpanded).toBe(false);
  });

  it("窄窗口自动收起，但不覆盖已存的展开偏好", () => {
    stubStorage();
    writeChatSidebarExpanded(scope, true);
    expect(initialChatSidebarCollapsed(scope, { narrow: true })).toBe(true);
    expect(readGroupViewPrefs(scope).chatSidebarExpanded).toBe(true);
  });

  it("上次群聊已失效：回退第一项并标记失效，不抛错", () => {
    stubStorage();
    writeLastGroupId(scope, "g_deleted");
    expect(resolveInitialGroupId(groups, readGroupViewPrefs(scope).lastGroupId)).toEqual({
      groupId: "g1",
      stale: true
    });
    // 一个群聊都不剩：进入空状态，不把记录判成失效
    expect(resolveInitialGroupId([], "g_deleted")).toEqual({ groupId: null, stale: false });
    expect(resolveInitialGroupId([], null)).toEqual({ groupId: null, stale: false });
  });

  it("切换账号或工作区不串用：各自独立的 key 与记录", () => {
    stubStorage();
    const otherAccount: GroupViewScope = { accountId: "u_bob", workspace: scope.workspace };
    const otherWorkspace: GroupViewScope = { accountId: "u_alice", workspace: "/Users/alice/other" };
    const keys = new Set([
      groupViewStorageKey(scope),
      groupViewStorageKey(otherAccount),
      groupViewStorageKey(otherWorkspace),
      groupViewStorageKey(defaultScope),
      groupViewStorageKey({ accountId: "u/alice", workspace: "/Users/alice/project" })
    ]);
    expect(keys.size).toBe(5);

    writeLastGroupId(scope, "g2");
    writeChatSidebarExpanded(scope, false);
    writeLastGroupId(otherAccount, "g3");
    writeChatSidebarExpanded(otherAccount, true);

    expect(readGroupViewPrefs(otherAccount)).toEqual({ lastGroupId: "g3", chatSidebarExpanded: true });
    expect(readGroupViewPrefs(otherWorkspace)).toEqual({ lastGroupId: null, chatSidebarExpanded: true });
    expect(readGroupViewPrefs(defaultScope)).toEqual({ lastGroupId: null, chatSidebarExpanded: true });
    expect(readGroupViewPrefs(scope)).toEqual({ lastGroupId: "g2", chatSidebarExpanded: false });
  });

  it("脏数据与存储不可用：回退默认值，不抛错", () => {
    const values = stubStorage();
    const key = groupViewStorageKey(scope);
    values.set(key, "{不是 JSON");
    expect(readGroupViewPrefs(scope)).toEqual({ lastGroupId: null, chatSidebarExpanded: true });
    values.set(key, JSON.stringify({ lastGroupId: 42, chatSidebarExpanded: "no" }));
    expect(readGroupViewPrefs(scope)).toEqual({ lastGroupId: null, chatSidebarExpanded: true });
    values.set(key, JSON.stringify({ lastGroupId: "   " }));
    expect(parseGroupViewPrefs(JSON.parse(values.get(key) as string)).lastGroupId).toBeNull();

    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("storage disabled"); },
      setItem: () => { throw new Error("quota exceeded"); }
    });
    expect(readGroupViewPrefs(scope)).toEqual({ lastGroupId: null, chatSidebarExpanded: true });
    expect(writeLastGroupId(scope, "g2")).toBe(false);
    expect(writeChatSidebarExpanded(scope, false)).toBe(false);
    expect(initialChatSidebarCollapsed(scope, { narrow: false })).toBe(false);
  });
});
