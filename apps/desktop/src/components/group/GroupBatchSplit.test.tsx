import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupBatchSplit } from "./GroupBatchSplit";
import type { GroupBatchDispatch } from "../../lib/group-batch";
import type { GroupMessageView } from "../../lib/workspace-types";

const noop = () => {};
const dispatch = (bot: string, patch: Partial<GroupBatchDispatch> = {}): GroupBatchDispatch => ({
  botName: bot, botId: bot, status: "accepted", taskId: `task-${bot}`, workerId: `worker-${bot}`, ...patch
});
const render = (dispatches: GroupBatchDispatch[], messages: GroupMessageView[] = []) => renderToStaticMarkup(
  <GroupBatchSplit batchId={1} createdAt={Date.now()} prompt="" bots={new Map()} dispatches={dispatches}
    streams={{}} taskMessages={new Map([["task-研发", messages]])} workers={new Map()} pendingApprovalTaskIds={new Set()}
    onInspectSandbox={noop} onReply={noop} onOpenTask={noop} />
);

describe("群派活分屏的真实状态", () => {
  it("部分启动失败不会消失，也不能打开未创建的工作区", () => {
    const markup = render([
      dispatch("产品"),
      dispatch("研发", { status: "failed", taskId: "", workerId: "", error: "工作区不可用" })
    ]);
    expect(markup).toContain("工作区不可用");
    expect(markup).toContain("打开 产品 的工作树详情");
    expect(markup).not.toContain("打开 研发 的工作树详情");
    expect(markup).toContain("1 失败");
    expect(markup).toContain('aria-valuenow="50"');
  });

  it("取消不算失败；等待回答不会冒充正在运行", () => {
    const markup = render([dispatch("产品", { status: "cancelled" }), dispatch("研发")], [{
      id: 2, groupId: "g", sender: "bot", botId: "研发", kind: "progress", content: "待选择",
      taskId: "task-研发", meta: { status: "waiting_input" }, createdAt: 1
    }]);
    expect(markup).toContain("1 待处理");
    expect(markup).toContain("1 已停止");
    expect(markup).toContain("等待你的回答");
    expect(markup).not.toContain("失败");
    expect(markup).not.toContain("进行中");
  });
});
