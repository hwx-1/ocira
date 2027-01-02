import { describe, expect, it } from "vitest";
import { searchGroupConversations } from "./group-search";
import type { GroupMessageView, GroupThreadInfo } from "./workspace-types";

const threads: GroupThreadInfo[] = [
  {
    id: "gth_main",
    groupId: "grp_1",
    title: "主对话",
    isDefault: true,
    messageCount: 2,
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: 2000
  },
  {
    id: "gth_rel",
    groupId: "grp_1",
    title: "发布回归验收",
    isDefault: false,
    messageCount: 3,
    lastMessagePreview: "已完成移动端回归检查",
    createdAt: 1500,
    updatedAt: 3000,
    lastMessageAt: 3000
  }
];

function msg(id: number, threadId: string, content: string, patch: Partial<GroupMessageView> = {}): GroupMessageView {
  return {
    id,
    groupId: "grp_1",
    threadId,
    sender: "bot",
    botId: "bot_qa",
    kind: "text",
    content,
    taskId: null,
    meta: null,
    createdAt: 1000 + id * 100,
    ...patch
  };
}

describe("group-search 群内跨对话搜索", () => {
  const bots = new Map([["bot_qa", { id: "bot_qa", name: "测试验收" }]]);

  it("同时匹配对话标题和各对话已加载消息，忽略已撤回消息（AC-15）", () => {
    const hits = searchGroupConversations({
      groupId: "grp_1",
      query: "回归",
      threads,
      messagesByThread: {
        gth_main: [
          msg(10, "gth_main", "今天先做回归用例梳理"),
          msg(11, "gth_main", "撤回的回归消息", { meta: { editState: "recalled" } })
        ]
      },
      bots
    });

    expect(hits.some((h) => h.kind === "thread" && h.threadId === "gth_rel")).toBe(true);
    expect(hits.some((h) => h.kind === "message" && h.threadId === "gth_main" && h.messageId === 10)).toBe(true);
    expect(hits.some((h) => h.kind === "message" && h.messageId === 11)).toBe(false);
    // gth_rel 未加载完整消息时命中 lastMessagePreview 摘要
    expect(hits.some((h) => h.kind === "message" && h.threadId === "gth_rel" && h.fromPreview)).toBe(true);
  });

  it("不跨群泄露消息，无结果返回空数组", () => {
    const hits = searchGroupConversations({
      groupId: "grp_1",
      query: "机密",
      threads,
      messagesByThread: {
        gth_main: [msg(20, "gth_main", "其他群的机密内容", { groupId: "grp_other" })]
      },
      bots
    });
    expect(hits).toEqual([]);
  });
});
