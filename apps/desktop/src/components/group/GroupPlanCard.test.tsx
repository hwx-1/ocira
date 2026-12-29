import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GroupPlanCard,
  GroupProgressCard,
  GroupSteerNotice,
  isGroupPlanMessage,
  isGroupProgressMessage,
  isGroupSteerMessage,
  parsePlanSteps,
  parseProgressSteps
} from "./GroupPlanCard";
import type { BotInfo, GroupBoardTaskView, GroupMessageView } from "../../lib/workspace-types";

function makeBot(id: string, name: string): BotInfo {
  return {
    id,
    name,
    avatar: "B",
    persona: "",
    expertId: null,
    preferredModelId: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1
  } as BotInfo;
}

const bots = new Map<string, BotInfo>([
  ["pm", makeBot("pm", "产品")],
  ["design", makeBot("design", "设计师")],
  ["cto", makeBot("cto", "首席架构师 & 技术总监 (CTO)")],
  ["fe", makeBot("fe", "资深前端工程师")],
  ["be", makeBot("be", "资深后端工程师")],
  ["fs", makeBot("fs", "全栈地基工程师")]
]);

describe("GroupPlanCard", () => {
  it("parses legacy comma-separated coordinator plan messages into structured collapsible steps", () => {
    const legacyContent =
      "总控计划 · 产品「制定群聊多会话一期 PRD」，设计师「设计群聊多会话交互」，首席架构师 & 技术总监 (CTO)「梳理现有链路与技术架构」，首席架构师 & 技术总监 (CTO)「确定技术 RFC 与开发边界」，全栈地基工程师「建立多会话共享基础能力」，资深后端工程师「实现会话服务与上下文隔离」，资深前端工程师「实现群聊多会话界面」，资深前端工程师「完成前后端联调与端到端测试」，首席架构师 & 技术总监 (CTO)「独立架构与代码审查」，全栈地基工程师「执行独立回归与构建验证」，产品「核对产品验收与交付范围」";
    const msg: GroupMessageView = {
      id: 101,
      groupId: "g1",
      sender: "system",
      botId: null,
      kind: "text",
      content: legacyContent,
      taskId: null,
      meta: { autoDispatchFromChat: true, sourceMessageId: 100, planState: "executing" },
      createdAt: Date.now()
    };

    expect(isGroupPlanMessage(msg)).toBe(true);
    const steps = parsePlanSteps(msg, [], bots);
    expect(steps).toHaveLength(11);
    expect(steps[0]).toMatchObject({ index: 1, botId: "pm", botName: "产品", title: "制定群聊多会话一期 PRD" });
    expect(steps[2]).toMatchObject({ index: 3, botId: "cto", botName: "首席架构师 & 技术总监 (CTO)", title: "梳理现有链路与技术架构" });

    const html = renderToStaticMarkup(
      <GroupPlanCard message={msg} boardTasks={[]} bots={bots} onOpenBoard={() => undefined} />
    );
    expect(html).toContain("总控计划");
    expect(html).toContain("共 11 项步骤");
    expect(html).toContain("展开其余 7 项步骤");
    expect(html).toContain("任务板");
  });

  it("merges structured planSteps with live board task statuses and renders progress", () => {
    const msg: GroupMessageView = {
      id: 201,
      groupId: "g1",
      sender: "system",
      botId: null,
      kind: "text",
      content: "总控计划 · 产品「制定 PRD」，资深前端工程师「实现界面」",
      taskId: null,
      meta: {
        sourceMessageId: 200,
        planState: "executing",
        planSteps: [
          { id: "bt_1", botId: "pm", botName: "产品", title: "制定 PRD", kind: "analysis" },
          { id: "bt_2", botId: "fe", botName: "资深前端工程师", title: "实现界面", kind: "edit" }
        ]
      },
      createdAt: Date.now()
    };
    const boardTasks: GroupBoardTaskView[] = [
      {
        id: "bt_1",
        groupId: "g1",
        title: "制定 PRD",
        instruction: "写 PRD",
        publisher: "lead",
        status: "completed",
        assigneeBotId: "pm",
        claimedByBotId: "pm",
        taskId: "task_1",
        planSourceId: 200,
        createdAt: 1,
        updatedAt: 2
      } as GroupBoardTaskView,
      {
        id: "bt_2",
        groupId: "g1",
        title: "实现界面",
        instruction: "写前端",
        publisher: "lead",
        status: "claimed",
        assigneeBotId: "fe",
        claimedByBotId: "fe",
        taskId: "task_2",
        planSourceId: 200,
        createdAt: 1,
        updatedAt: 2
      } as GroupBoardTaskView
    ];

    const html = renderToStaticMarkup(
      <GroupPlanCard message={msg} boardTasks={boardTasks} bots={bots} planState="executing" />
    );
    expect(html).toContain("1/2 已完成");
    expect(html).toContain("已完成");
    expect(html).toContain("执行中");
    expect(html).not.toContain("展开其余");
  });

  it("shows one compact summary from the board snapshot even when names and titles contain delimiters", () => {
    const step = { id: "edit", botId: "fe", botName: "开发，A", title: "核对「工具区」", status: "claimed" as const };
    const msg: GroupMessageView = {
      id: 302, groupId: "g1", sender: "system", botId: null, kind: "text", taskId: null,
      content: "旧客户端的文案可能不同", createdAt: Date.now(),
      meta: { intent: "progress", planProgress: { summary: "执行中 · 已交付 0/1", steps: [step] } }
    };
    expect(isGroupProgressMessage(msg)).toBe(true);
    expect(parseProgressSteps(msg, bots)).toEqual([{ ...step, index: 1 }]);
    const html = renderToStaticMarkup(<GroupProgressCard message={msg} bots={bots} />);
    expect(html).toContain("执行中 · 已交付 0/1");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("<ol");
  });

  it("parses progress messages and renders steer notices cleanly", () => {
    const progressMsg: GroupMessageView = {
      id: 301,
      groupId: "g1",
      sender: "system",
      botId: null,
      kind: "text",
      content: "任务进度 · 产品「制定 PRD」completed，资深前端工程师「实现界面」waiting_dependency",
      taskId: null,
      meta: { intent: "progress" },
      createdAt: Date.now()
    };
    expect(isGroupProgressMessage(progressMsg)).toBe(true);
    expect(parseProgressSteps(progressMsg, bots)).toMatchObject([
      { botName: "产品", title: "制定 PRD", status: "completed" },
      { botName: "资深前端工程师", title: "实现界面", status: "waiting_dependency" }
    ]);
    const progressHtml = renderToStaticMarkup(<GroupProgressCard message={progressMsg} bots={bots} />);
    expect(progressHtml).toContain("1/2 已完成");
    expect(progressHtml).toContain("等待前置");

    const steerMsg: GroupMessageView = {
      id: 302,
      groupId: "g1",
      sender: "system",
      botId: null,
      kind: "text",
      content: "已中途同步新方向 · 已实时注入运行中的「产品」，并将同步到后续 2 项待执行步骤。",
      taskId: null,
      meta: { planSteer: true, pendingStepsCount: 2 },
      createdAt: Date.now()
    };
    expect(isGroupSteerMessage(steerMsg)).toBe(true);
    const steerHtml = renderToStaticMarkup(<GroupSteerNotice message={steerMsg} />);
    expect(steerHtml).toContain("已中途同步新方向");
  });

  it("keeps the original plan and adds corrections once without treating a blocked review as success", () => {
    const message: GroupMessageView = {
      id: 20, groupId: "g1", sender: "system", botId: null, kind: "text", taskId: null, createdAt: 1,
      content: "总控计划 · 资深前端工程师「调整工具区」",
      meta: { sourceMessageId: 19, planState: "executing", planSteps: [
        { id: "base", botId: "fe", botName: "资深前端工程师", title: "调整工具区", kind: "edit" }
      ] }
    };
    const done = { id: "base", title: "调整工具区", planSourceId: 19, status: "completed", assigneeBotId: "fe" } as GroupBoardTaskView;
    const blocked = renderToStaticMarkup(<GroupPlanCard message={message} boardTasks={[done]} bots={bots} planState="blocked" />);
    expect(blocked).toContain("验收未通过");
    expect(blocked).not.toContain("1/1 已完成");
    expect(blocked).not.toContain("width:100%");
    expect(blocked).toContain("查看 1 步");
    expect(blocked).not.toContain("调整工具区");
    const board: GroupBoardTaskView[] = [
      done, { ...done, id: "other", planSourceId: 41 }, { ...done, id: "fix", title: "修复回弹", status: "claimed" },
      { ...done, id: "verify", title: "复测", status: "waiting_dependency", assigneeBotId: "fs" }
    ];
    expect(parsePlanSteps(message, board, bots).map(step => step.id)).toEqual(["base", "fix", "verify"]);
    const running = renderToStaticMarkup(<GroupPlanCard message={message} boardTasks={board} bots={bots} planState="executing" />);
    expect(running).toContain("1/3 已完成");
    expect(running).toContain("修复回弹");
    expect(running).toContain("等待前置");
  });
});
