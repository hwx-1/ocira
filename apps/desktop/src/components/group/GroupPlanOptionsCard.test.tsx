import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupPlanOptionsCard } from "./GroupPlanOptionsCard";
import {
  MAX_DISPATCH_DETAIL_CHARS,
  buildPlanOptionPrompt,
  buildReplyDispatchPrompt,
  findLatestPendingPlanOptions,
  resolveOptionTargetBotIds
} from "../../lib/group-plan-options";
import type { GroupMessageView } from "../../lib/workspace-types";

const noop = () => {};
const members = [
  { id: "fe", name: "前端主程", enabled: true },
  { id: "be", name: "后端主程", enabled: true },
  { id: "off", name: "休眠", enabled: false }
];

const msg = (partial: Partial<GroupMessageView> & { id: number; sender: "user" | "bot" | "system"; content: string }): GroupMessageView => ({
  groupId: "g1",
  botId: null,
  kind: "text",
  taskId: null,
  meta: null,
  createdAt: Date.now(),
  ...partial
});

describe("群聊 A/B/C/D 方案选择卡片", () => {
  it("从最新一轮 Bot 回复提取待选方案，并在用户回复或批次开工后自动消失", () => {
    const botReply = msg({
      id: 2,
      sender: "bot",
      botId: "fe",
      content: "### 方案 A：统一输入区（推荐）\n合并讨论与派活。\n### 方案 B：仅修自动派活\n保留双模式。"
    });
    const pending = findLatestPendingPlanOptions([
      msg({ id: 1, sender: "user", content: "给我几个方案" }),
      botReply
    ]);
    expect(pending?.messageId).toBe(2);
    expect(pending?.proposal.options.map((o) => o.key)).toEqual(["A", "B"]);

    // 之后出现新用户消息或任务派发批次 → 卡片自动隐藏
    expect(findLatestPendingPlanOptions([
      botReply,
      msg({ id: 3, sender: "user", content: "我选 A" })
    ])).toBeNull();
    expect(findLatestPendingPlanOptions([
      botReply,
      msg({ id: 4, sender: "system", content: "已派发", meta: { taskSessionBatch: true } })
    ])).toBeNull();
  });

  it("按方案指定成员 → 手动多选 → 提案者顺序解析派活目标并渲染 A/B/C 选项", () => {
    const options = [
      { key: "A", title: "全栈联动方案", summary: "前后端并行落地", recommended: true, bots: ["前端主程", "后端主程"] },
      { key: "B", title: "仅后端方案", summary: "先改守护进程" }
    ];
    expect(resolveOptionTargetBotIds(options[0], members, [], "fe")).toEqual(["fe", "be"]);
    expect(resolveOptionTargetBotIds(options[1], members, ["be"], "fe")).toEqual(["be"]);
    expect(resolveOptionTargetBotIds(options[1], members, [], "fe")).toEqual(["fe"]);

    const markup = renderToStaticMarkup(
      <GroupPlanOptionsCard
        pending={{ messageId: 10, botId: "fe", proposal: { question: "请选择落地方案", options } }}
        authorName="前端主程"
        members={members}
        selectedTargets={[]}
        onDispatchOption={noop}
        onReplyOption={noop}
        onDismiss={noop}
      />
    );
    expect(markup).toContain("请选择落地方案");
    expect(markup).toContain("A. 全栈联动方案");
    expect(markup).toContain("B. 仅后端方案");
    expect(markup).toContain("推荐");
    expect(markup).toContain("按方案 A 派活开工");
    expect(markup).toContain("前端主程、后端主程（并行直连当前分支）");

    const worktreeMarkup = renderToStaticMarkup(
      <GroupPlanOptionsCard
        pending={{ messageId: 10, botId: "fe", proposal: { question: "请选择落地方案", options } }}
        authorName="前端主程"
        members={members}
        selectedTargets={[]}
        isolation="worktree"
        onDispatchOption={noop}
        onReplyOption={noop}
        onDismiss={noop}
      />
    );
    expect(worktreeMarkup).toContain("前端主程、后端主程（并行独立工作树）");

    expect(buildPlanOptionPrompt(options[0], "补齐单测", "task")).toContain("【已选定方案 A 并立即派活】");
    expect(buildPlanOptionPrompt(options[0], "补齐单测", "chat")).toContain("我选择方案 A：全栈联动方案");
  });

  it("派活提示词严格控长并保留消息编号引用，避免把整段长讨论塞进不可裁剪任务提示词", () => {
    const hugeDiscussion = "这是一段超长的架构与排查讨论上下文。".repeat(400);
    const dispatchPrompt = buildReplyDispatchPrompt(hugeDiscussion, 88);
    expect(dispatchPrompt).toContain("#88");
    expect(dispatchPrompt).toContain("无需改动");
    expect(dispatchPrompt.length).toBeLessThan(MAX_DISPATCH_DETAIL_CHARS + 400);

    const longOptionPrompt = buildPlanOptionPrompt(
      { key: "A", title: "精简重构方案", summary: hugeDiscussion },
      "注意边界测试",
      "task",
      88
    );
    expect(longOptionPrompt).toContain("#88");
    expect(longOptionPrompt).toContain("注意边界测试");
    expect(longOptionPrompt.length).toBeLessThan(MAX_DISPATCH_DETAIL_CHARS + 500);
  });
});
