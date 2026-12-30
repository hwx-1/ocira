import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import type { GroupBoardTaskView, GroupInfo, GroupMessageView, WorkerInfo } from "../../lib/workspace-types";
import { GroupVisualBoard } from "./GroupVisualBoard";

const group: GroupInfo = {
  id: "group", name: "协作群", projectPath: "/repo", isolation: "worktree",
  memberIds: ["后端", "产品", "全栈", "总控", "前端", "架构", "设计师"], createdAt: 0, updatedAt: 0
};
const prompt: GroupMessageView = {
  id: 1, groupId: group.id, sender: "user", botId: null, taskId: null, kind: "text",
  content: "@产品 你再看看", meta: { mode: "chat" }, createdAt: 10
};

function boardTask(id: string, patch: Partial<GroupBoardTaskView> = {}): GroupBoardTaskView {
  return {
    id, groupId: group.id, title: id, instruction: "执行步骤", publisher: "总控",
    status: "queued", claimedByBotId: null, taskId: null, progress: [], output: null,
    error: null, createdAt: 10, updatedAt: 10, completedAt: null, ...patch
  };
}

function groupWorker(id: string, botId: string, taskId: string, state: WorkerInfo["state"], groupThreadId?: string): WorkerInfo {
  return {
    id, groupId: group.id, botId, taskId, state, groupThreadId,
    agentKind: "builtin", agent: null, projectPath: "/repo", runId: null, runTaskId: null,
    worktreePath: "/tmp/wt", branchName: "myagent/" + taskId, baseRef: "main", keepOpen: false,
    currentInstructionId: null, terminalId: null, releasedAt: null, round: 1, queuedInstructions: 0,
    paused: false, createdAt: 10, updatedAt: 10
  };
}

it("讨论时只显示回复状态，任务真正派发后只为接收人渲染进度和详情", () => {
  const props = {
    group, bots: [], workers: [], boardTasks: [], openWorkerId: null, onOpenWorker() {}, onOpenTask() {}
  };
  const chat = renderToStaticMarkup(<GroupVisualBoard {...props}
    messages={[prompt]} discussions={[{ botId: "产品" }]}
    statuses={[{ botId: "产品", taskId: "old", status: "failed", updatedAt: 1 }]} />);
  expect(chat.match(/等待任务派发/g)).toHaveLength(6);
  expect(chat.match(/正在回复群消息/g)).toHaveLength(1);
  expect(chat).not.toMatch(/@产品|任务详情|当前任务|最近任务|失败/);

  const task = renderToStaticMarkup(<GroupVisualBoard {...props}
    messages={[{ ...prompt, meta: { mode: "task" } }, {
      ...prompt, id: 2, sender: "system", content: "已派发", meta: {
        taskSessionBatch: true, mode: "task", prompt: prompt.content,
        dispatches: [{ botId: "产品", botName: "产品", taskId: "t", workerId: "w", status: "running" }]
      }
    }]} discussions={[]} statuses={[{ botId: "产品", taskId: "t", status: "running", updatedAt: 11 }]} />);
  expect(task.match(/等待任务派发/g)).toHaveLength(6);
  expect(task.match(/@产品 你再看看/g)).toHaveLength(1);
  expect(task.match(/>任务详情</g)).toHaveLength(1);
  expect(task.match(/当前任务/g)).toHaveLength(1);
});

it("新对话中总控未给设计派活时，不串入其他对话的历史失败与阻塞任务", () => {
  const mainThread = defaultGroupThreadId(group.id);
  const imageThread = "gth_image_paste";
  const boardTasks: GroupBoardTaskView[] = [
    boardTask("bt_design_old", {
      title: "设计群聊多会话交互", planSourceId: 10, planThreadId: mainThread,
      assigneeBotId: "设计师", claimedByBotId: "设计师", taskId: "t_design_old",
      status: "failed", error: "未取得本步骤要求的文件变更，未通过交付检查。", createdAt: 10, updatedAt: 20
    }),
    boardTask("bt_pm_old", {
      title: "核对产品验收与交付范围", planSourceId: 10, planThreadId: mainThread,
      assigneeBotId: "产品", dependencyIds: ["bt_design_old"], status: "waiting_dependency", createdAt: 10, updatedAt: 20
    }),
    boardTask("bt_fs_new", {
      title: "核查群聊图片处理链路及现有方案", planSourceId: 50, planThreadId: imageThread,
      assigneeBotId: "全栈", claimedByBotId: "全栈", taskId: "t_fs_new", status: "running", createdAt: 100, updatedAt: 105
    }),
    boardTask("bt_fe_new", {
      title: "实现群聊图片粘贴与多图上传交互", planSourceId: 50, planThreadId: imageThread,
      assigneeBotId: "前端", dependencyIds: ["bt_fs_new"], status: "waiting_dependency", createdAt: 100, updatedAt: 105
    }),
    // 已删对话遗留的孤儿计划条目（planThreadId 为 null）也不应泄露到任何会话
    boardTask("bt_orphan", {
      title: "已删会话遗留任务", planSourceId: 3, planThreadId: null,
      assigneeBotId: "架构", status: "failed", error: "孤儿错误", createdAt: 5, updatedAt: 5
    })
  ];
  const statuses = [
    { botId: "设计师", taskId: "t_design_old", status: "failed" as const, threadId: mainThread, updatedAt: 20 },
    { botId: "全栈", taskId: "t_fs_new", status: "running" as const, threadId: imageThread, updatedAt: 105 }
  ];
  const workers = [
    groupWorker("w_design_old", "设计师", "t_design_old", "failed", mainThread),
    groupWorker("w_fs_new", "全栈", "t_fs_new", "running", imageThread)
  ];

  const imageHtml = renderToStaticMarkup(
    <GroupVisualBoard group={group} threadId={imageThread} currentPlanId={50} bots={[]}
      statuses={statuses} workers={workers} messages={[]} boardTasks={boardTasks}
      discussions={[]} openWorkerId={null} onOpenWorker={() => {}} onOpenTask={() => {}} />
  );
  expect(imageHtml).toContain("核查群聊图片处理链路及现有方案");
  expect(imageHtml).toContain("实现群聊图片粘贴与多图上传交互");
  expect(imageHtml).not.toContain("设计群聊多会话交互");
  expect(imageHtml).not.toContain("未取得本步骤要求的文件变更");
  expect(imageHtml).not.toContain("核对产品验收与交付范围");
  expect(imageHtml).not.toContain("已删会话遗留任务");
  expect(imageHtml).not.toContain("1 失败");
  expect(imageHtml.match(/等待任务派发/g)).toHaveLength(5);

  // 切回原对话时，原对话的失败与阻塞仍完整保留
  const mainHtml = renderToStaticMarkup(
    <GroupVisualBoard group={group} threadId={mainThread} currentPlanId={10} bots={[]}
      statuses={statuses} workers={workers} messages={[]} boardTasks={boardTasks}
      discussions={[]} openWorkerId={null} onOpenWorker={() => {}} onOpenTask={() => {}} />
  );
  expect(mainHtml).toContain("设计群聊多会话交互");
  expect(mainHtml).toContain("未取得本步骤要求的文件变更");
  expect(mainHtml).toContain("1 失败");
  expect(mainHtml).not.toContain("核查群聊图片处理链路及现有方案");
  expect(mainHtml).not.toContain("已删会话遗留任务");
});

it("同一对话开启新一轮总控计划且未给设计派活时，不沿用上一轮计划的设计报错", () => {
  const threadId = "gth_same_thread";
  const boardTasks: GroupBoardTaskView[] = [
    boardTask("bt_old_design", {
      title: "设计群聊多会话交互", planSourceId: 10, planThreadId: threadId,
      assigneeBotId: "设计师", claimedByBotId: "设计师", taskId: "t_old_design",
      status: "failed", error: "未取得本步骤要求的文件变更，未通过交付检查。", createdAt: 10, updatedAt: 20
    }),
    boardTask("bt_new_dev", {
      title: "修复图片粘贴", planSourceId: 50, planThreadId: threadId,
      assigneeBotId: "前端", claimedByBotId: "前端", taskId: "t_new_dev",
      status: "running", createdAt: 100, updatedAt: 110
    })
  ];
  const messages: GroupMessageView[] = [
    {
      id: 11, groupId: group.id, threadId, sender: "system", botId: null, taskId: null, kind: "text",
      content: "已派发", createdAt: 11, meta: {
        taskSessionBatch: true, mode: "task", prompt: "旧批次",
        dispatches: [{ botId: "设计师", botName: "设计师", taskId: "t_old_design", workerId: "w_old", status: "failed" }]
      }
    }
  ];
  const html = renderToStaticMarkup(
    <GroupVisualBoard group={group} threadId={threadId} currentPlanId={50} bots={[]}
      statuses={[
        { botId: "设计师", taskId: "t_old_design", status: "failed", threadId, updatedAt: 20 },
        { botId: "前端", taskId: "t_new_dev", status: "running", threadId, updatedAt: 110 }
      ]}
      workers={[
        groupWorker("w_old", "设计师", "t_old_design", "failed", threadId),
        groupWorker("w_new", "前端", "t_new_dev", "running", threadId)
      ]}
      messages={messages} boardTasks={boardTasks} discussions={[]}
      openWorkerId={null} onOpenWorker={() => {}} onOpenTask={() => {}} />
  );
  expect(html).toContain("修复图片粘贴");
  expect(html).not.toContain("设计群聊多会话交互");
  expect(html).not.toContain("未取得本步骤要求的文件变更");
  expect(html).not.toContain("失败");
  expect(html.match(/等待任务派发/g)).toHaveLength(6);
});
