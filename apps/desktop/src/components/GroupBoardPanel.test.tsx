import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo, GroupBoardTaskView } from "../lib/workspace-types";
import { GroupBoardPanel } from "./GroupBoardPanel";

const bot: BotInfo = {
  id: "bot", name: "前端审查官", avatar: "shield", persona: "", preferredModelId: null,
  directory: "", projectPath: null, enabled: true, expertId: null, approvalMode: "manual",
  createdBy: "user", createdAt: 0, updatedAt: 0
};

function task(status: GroupBoardTaskView["status"], fields?: Partial<GroupBoardTaskView>): GroupBoardTaskView {
  return {
    id: status, groupId: "group", title: "检查登录", instruction: "补上单测", publisher: "user",
    status, claimedByBotId: null, taskId: null, progress: [], output: null, error: null,
    createdAt: 0, updatedAt: 0, completedAt: null, ...fields
  };
}

function render(tasks: GroupBoardTaskView[], disabled = false) {
  return renderToStaticMarkup(
    <GroupBoardPanel tasks={tasks} bots={[bot]} disabled={disabled}
      onCreate={vi.fn()} onCancel={vi.fn()} onDelete={vi.fn()} onDispatch={vi.fn()} onOpenTask={vi.fn()} />
  );
}

describe("群任务板", () => {
  it("按名称显示总控安排的多项前置交付，不提供重复认领入口", () => {
    const html = render([
      task("claimed", { id: "a", title: "前端实现", planSourceId: 8 }),
      task("completed", { id: "b", title: "接口定义", planSourceId: 8 }),
      task("waiting_dependency", { id: "c", planSourceId: 8, dependencyIds: ["a", "b"] })
    ]);
    expect(html).toContain("前置任务 · 前端实现、接口定义");
    expect(html).toContain("已派发");
    expect(html).not.toContain("让 Bot 认领并开工");
  });

  it("空态只保留新建入口，按需打开编辑器", () => {
    const html = render([]);
    expect(html.match(/<button /g)).toHaveLength(1);
    expect(html).toContain('aria-label="新建任务"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toMatch(/<input|<textarea|role="dialog"|空闲 Bot|待认领/);
  });

  it("仅对待认领任务显示手动派发，离线时禁用写入", () => {
    const html = render([task("open"), task("claimed"), task("running"), task("completed")], true);
    expect(html).toContain('title="让 Bot 认领并开工（1 条待认领）"');
    expect(html).toContain('title="已完成 1 项，共 4 项"');
    const buttons = html.match(/<button [^>]*>/g) ?? [];
    expect(buttons).toHaveLength(6);
    for (const button of buttons) {
      expect(button).toContain("aria-label=");
      expect(button).toContain("title=");
      expect(button).toContain('disabled=""');
    }
    expect(render([task("claimed"), task("queued")])).not.toContain("让 Bot 认领并开工");
  });

  it("审批、排队和执行中的任务可取消但不能删除，结束后才显示删除", () => {
    for (const status of ["open", "waiting_dependency", "submitted", "claimed", "pending_approval", "revising", "approved", "queued", "running"] as const) {
      const html = render([task(status)]);
      expect(html).toContain('aria-label="取消任务"');
      expect(html).not.toContain("从任务板删除");
    }
    for (const status of ["cancelled", "completed", "failed"] as const) {
      const html = render([task(status)]);
      expect(html).toContain('aria-label="从任务板删除"');
      expect(html).not.toContain("取消任务");
    }
  });

  it("关联执行任务时，明确取消仅作用于任务板条目", () => {
    for (const status of ["claimed", "queued", "running"] as const) {
      const html = render([task(status, { taskId: "task" })]);
      expect(html).toContain('aria-label="查看任务"');
      expect(html).toContain('aria-label="取消任务板条目"');
      expect(html).toContain("不会停止关联任务的执行");
      expect(html).not.toContain('aria-label="取消任务"');
    }
  });

  it("等待中的任务显示前置与指定成员，不能抢跑或删除交接来源", () => {
    const html = render([task("submitted", { id: "prd", title: "产品方案" }),
      task("waiting_dependency", { prerequisiteId: "prd", assigneeBotId: bot.id })]);
    expect(html).toContain("等待前置任务");
    expect(html).toContain("前置：产品方案");
    expect(html).toContain("指定成员：前端审查官");
    expect(html).not.toContain("让 Bot 认领并开工");
    const ready = render([task("completed", { id: "prd" }), task("open", { prerequisiteId: "prd" })]);
    expect(ready).toContain("暂不能删除");
    expect(ready).toContain("让 Bot 认领并开工");
  });

  it("显示已认领任务的最新进度，展开后用中文标明执行阶段", () => {
    const html = render([task("claimed", {
      claimedByBotId: bot.id, progress: [{ phase: "running", summary: "验证键盘导航", timestamp: 1 }]
    })]);
    expect(html.split("</summary>")[0]).toContain("验证键盘导航");
    expect(html).toContain(">执行中</span>");
    expect(html).not.toContain(">running<");
  });

  it("已有任务时仍保留手动新建入口，终态后待认领角标递减且任务留在板上", () => {
    const open = render([task("open", { id: "a" }), task("open", { id: "b" })]);
    expect(open).toContain('aria-label="新建任务"');
    expect(open).toContain('title="新建任务"');
    expect(open).toContain('title="让 Bot 认领并开工（2 条待认领）"');
    const settled = render([task("open", { id: "a" }), task("failed", { id: "b", error: "执行中断" })]);
    expect(settled).toContain('title="让 Bot 认领并开工（1 条待认领）"');
    expect(settled).toContain("执行中断");
    expect(settled).toContain("已完成 0 项，共 2 项");
  });

  it("任务标题与执行指令按纯文本渲染，不解析为 HTML", () => {
    const html = render([task("open", {
      title: '<img src=x onerror="alert(1)">',
      instruction: "<script>alert(1)</script>\n复核 <b>加粗</b>"
    })]);
    expect(html).not.toMatch(/<img src=x/);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=");
  });

  it("保留认领人、执行入口、最近五条汇报、结果与错误", () => {
    const html = render([task("completed", {
      claimedByBotId: bot.id, taskId: "task",
      progress: Array.from({ length: 6 }, (_, i) => ({ phase: "测试", summary: `进度${i}`, percent: i * 20, timestamp: i })),
      output: "验证通过"
    }), task("failed", { error: "项目未找到" })]);
    expect(html).toContain('title="认领者：前端审查官"');
    expect(html).toContain('aria-label="查看任务"');
    expect(html).not.toContain("进度0");
    expect(html).toContain("进度5");
    expect(html).toContain("100%");
    expect(html).toContain("验证通过");
    expect(html).toContain("项目未找到");
  });
});
