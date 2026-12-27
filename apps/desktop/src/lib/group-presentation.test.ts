import { describe, expect, it } from "vitest";
import type { GroupBoardTaskView, GroupMessageView } from "./workspace-types";
import { groupAnswer, groupBoardColumns, latestGroupPreview, messagePreview, recentGroupAssets } from "./group-presentation";

function message(content: string, overrides: Partial<GroupMessageView> = {}): GroupMessageView {
  return {
    id: 1, groupId: "g", sender: "bot", botId: "b", kind: "text", content, taskId: null,
    meta: null, createdAt: 10, ...overrides
  };
}

function task(status: GroupBoardTaskView["status"], output: string | null = null): GroupBoardTaskView {
  return {
    id: status, groupId: "g", title: "检查登录", instruction: "补上单测", publisher: "user",
    status, claimedByBotId: null, taskId: null, progress: [], output, error: null,
    createdAt: 0, updatedAt: 30, completedAt: null
  };
}

const notice = (name: string, size: number) =>
  "**已生成素材（已写入项目目录）**\n- `assets/" + name + "`（图片，" + size + " B）";

describe("群聊工作区", () => {
  it("复制使用完整公开正文，排除编排、派发和素材清单", () => {
    const body = "结论\n\n" + "保留全文".repeat(180);
    const answer = groupAnswer("▶ [启动节点 1]\n" + body + "\n\n" + notice("test.png", 3) +
      "\n\n```group-dispatch\ninternal\n```");
    expect(answer.body).toBe(body);
    expect(answer.assets).toHaveLength(1);
  });

  it("更正和撤回后预览跳过失效回复，不会搜索到旧文本", () => {
    const source = message("已更正", { sender: "user", meta: { editState: "discussion", revision: 2 } });
    const hidden = message("旧回复", { id: 2, meta: { editState: "superseded", revision: 2 } });
    expect(latestGroupPreview([source, hidden])).toBe(source);
    expect(latestGroupPreview([source, hidden], "旧回复")).toBeUndefined();
    const recalled = message("已更正", { sender: "user", meta: { editState: "recalled", revision: 3 } });
    expect(messagePreview(latestGroupPreview([recalled, hidden])!)).toBe("已撤回一条消息");
    expect(latestGroupPreview([recalled, hidden], "已更正")).toBeUndefined();
  });

  it("任务状态在四列间不重不漏，保留派发与审核的先后顺序", () => {
    const states: GroupBoardTaskView["status"][] = [
      "open", "queued", "claimed", "pending_approval", "approved", "running", "revising",
      "waiting_dependency", "submitted", "completed", "failed", "cancelled"
    ];
    const tasks = states.map(status => task(status));
    expect(groupBoardColumns(tasks).map(c => c.tasks.map(t => t.status))).toEqual([
      ["open", "approved", "waiting_dependency"], ["queued", "claimed", "running", "revising"],
      ["pending_approval", "submitted"], ["completed", "failed", "cancelled"]
    ]);
    expect(tasks.map(t => t.status)).toEqual(states);
  });

  it("搜索和群预览隐藏完整及尚未闭合的派发指令", () => {
    for (const block of ["```group-dispatch\nsecret\n```", "```options\nsecret"]) {
      expect(messagePreview(message("回复\n\n   内容\n" + block))).toBe("回复 内容");
    }
  });

  it("共享文件按最近生成顺序合并任务、消息和结果，同一路径保留最新版", () => {
    const messages = [
      message(notice("hero.png", 1)),
      message("执行结束", { sender: "system", kind: "result", meta: { result: notice("logo.svg", 2) } }),
      message(notice("draft.png", 4), { sender: "user" })
    ];
    const files = recentGroupAssets(messages, [task("completed", notice("hero.png", 3))]);
    expect(files.map(f => [f.path, f.bytes])).toEqual([["assets/hero.png", 3], ["assets/logo.svg", 2]]);
  });

  it("普通文件引用不会被误识别为已落盘的共享文件", () => {
    expect(recentGroupAssets([message("请参考 assets/example.png")], [task("open")])).toEqual([]);
  });
});
