import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { GroupInfo, GroupMessageView } from "../../lib/workspace-types";
import { GroupVisualBoard } from "./GroupVisualBoard";

const group: GroupInfo = {
  id: "group", name: "协作群", projectPath: "/repo", isolation: "worktree",
  memberIds: ["后端", "产品", "全栈", "总控", "前端", "架构"], createdAt: 0, updatedAt: 0
};
const prompt: GroupMessageView = {
  id: 1, groupId: group.id, sender: "user", botId: null, taskId: null, kind: "text",
  content: "@产品 你再看看", meta: { mode: "chat" }, createdAt: 10
};

it("讨论时只显示回复状态，任务真正派发后只为接收人渲染进度和详情", () => {
  const props = {
    group, bots: [], workers: [], boardTasks: [], openWorkerId: null, onOpenWorker() {}, onOpenTask() {}
  };
  const chat = renderToStaticMarkup(<GroupVisualBoard {...props}
    messages={[prompt]} discussions={[{ botId: "产品" }]}
    statuses={[{ botId: "产品", taskId: "old", status: "failed", updatedAt: 1 }]} />);
  expect(chat.match(/等待任务派发/g)).toHaveLength(5);
  expect(chat.match(/正在回复群消息/g)).toHaveLength(1);
  expect(chat).not.toMatch(/@产品|任务详情|当前任务|最近任务|失败/);

  const task = renderToStaticMarkup(<GroupVisualBoard {...props}
    messages={[{ ...prompt, meta: { mode: "task" } }, {
      ...prompt, id: 2, sender: "system", content: "已派发", meta: {
        taskSessionBatch: true, mode: "task", prompt: prompt.content,
        dispatches: [{ botId: "产品", botName: "产品", taskId: "t", workerId: "w", status: "running" }]
      }
    }]} discussions={[]} statuses={[{ botId: "产品", taskId: "t", status: "running", updatedAt: 11 }]} />);
  expect(task.match(/等待任务派发/g)).toHaveLength(5);
  expect(task.match(/@产品 你再看看/g)).toHaveLength(1);
  expect(task.match(/>任务详情</g)).toHaveLength(1);
  expect(task.match(/当前任务/g)).toHaveLength(1);
});
