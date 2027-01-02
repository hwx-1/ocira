import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GroupNavigation, GroupTabs } from "./GroupNavigation";
import { GroupComposerActions } from "./GroupComposerActions";
import { GroupGateCard } from "./GroupGateCard";
import { createGroupStreamStore } from "../../lib/group-stream-store";
import type { CollabApi } from "../../hooks/useCollab";

describe("群聊工作区控件", () => {
  it("只标记当前页签，变更数来自工作区", () => {
    const html = renderToStaticMarkup(<GroupTabs view="changes" count={6} onChange={vi.fn()} />);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="变更文件"');
    expect(html).toContain("<small>6</small>");
    expect(renderToStaticMarkup(<GroupTabs view="board" count={0} onChange={vi.fn()} />)).not.toContain("<small>");
  });

  it("发送期间锁定提及、技能和重复发送，保留权限状态", () => {
    const html = renderToStaticMarkup(<GroupComposerActions task={false} coordinator automatic saving={false}
      canMention canPick picking selected={2} busy canStopPlan disabled={false} empty={false}
      permissions={<span>工作区可写</span>} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onStopPlan={vi.fn()} onSend={vi.fn()} />);
    for (const name of ["提及成员", "调用技能", "停止计划", "发送消息"]) {
      const tag = html.match(new RegExp('<button[^>]*aria-label="' + name + '"[^>]*>'))?.[0];
      expect(tag).toContain('disabled=""');
    }
    expect(html).toContain("工作区可写");
    expect(html).toContain("成员 2");

    const autoTask = renderToStaticMarkup(<GroupComposerActions task={false} effectiveTask autoSwitched coordinator automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onSend={vi.fn()} />);
    expect(autoTask).toContain('title="立即开工 · 自动识别"');
    expect(autoTask).toContain('title="发送执行指令"');
    expect(autoTask).toContain("立即开工</button>");
    expect(autoTask).toContain('aria-pressed="true"');

    const autoChat = renderToStaticMarkup(<GroupComposerActions task effectiveTask={false} autoSwitched coordinator={false} automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onSend={vi.fn()} />);
    expect(autoChat).toContain('title="群内讨论 · 自动识别"');
    expect(autoChat).toContain('title="发送讨论消息"');
    expect(autoChat).toContain("群内讨论</button>");
  });

  it("停止计划按钮以方形图标置于发送键同一操作区，不阻断空输入停计划与正常发送", () => {
    const activeHtml = renderToStaticMarkup(<GroupComposerActions task={false} coordinator automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} canStopPlan disabled={false} empty
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onStopPlan={vi.fn()} onSend={vi.fn()} />);
    const groupMatch = activeHtml.match(/<div class="gc-send-group">([\s\S]*?)<\/div>/);
    expect(groupMatch?.[1]).toBeTruthy();
    expect(groupMatch?.[1]).toContain('class="gc-stop"');
    expect(groupMatch?.[1]).toContain('title="停止计划"');
    expect(groupMatch?.[1]).toContain('aria-label="停止计划"');
    expect(groupMatch?.[1]).toContain("lucide-square");
    expect(groupMatch?.[1]).toContain('class="gc-send"');
    expect(groupMatch?.[1]).not.toContain(">暂停计划<");
    expect(groupMatch?.[1]).not.toContain(">停止计划<");
    const stopTag = activeHtml.match(/<button[^>]*aria-label="停止计划"[^>]*>/)?.[0];
    const sendTag = activeHtml.match(/<button[^>]*aria-label="发送消息"[^>]*>/)?.[0];
    expect(stopTag).not.toContain('disabled=""');
    expect(sendTag).toContain('disabled=""');

    const stoppingHtml = renderToStaticMarkup(<GroupComposerActions task={false} coordinator automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} stoppingPlan canStopPlan disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onStopPlan={vi.fn()} onSend={vi.fn()} />);
    const stoppingTag = stoppingHtml.match(/<button[^>]*aria-label="停止计划"[^>]*>/)?.[0];
    expect(stoppingTag).toContain('disabled=""');
    expect(stoppingTag).toContain('aria-busy="true"');
    expect(stoppingHtml.match(/<button[^>]*aria-label="发送消息"[^>]*>/)?.[0]).toContain('disabled=""');

    const idleHtml = renderToStaticMarkup(<GroupComposerActions task={false} coordinator automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} canStopPlan={false} disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onStopPlan={vi.fn()} onSend={vi.fn()} />);
    expect(idleHtml).not.toContain('aria-label="停止计划"');
    expect(idleHtml.match(/<button[^>]*aria-label="发送消息"[^>]*>/)?.[0]).not.toContain('disabled=""');
    const tools = (html: string) => html.match(/<div class="gc-actions-tools">([\s\S]*?)<\/div>/)?.[1];
    expect(tools(activeHtml)).toContain('aria-label="提及成员"');
    expect(tools(activeHtml)).not.toContain("gc-stop");
    expect(tools(idleHtml)).toBe(tools(activeHtml));
    expect(idleHtml).toContain('<div class="gc-send-group"><button class="gc-send"');
  });

  it("待确认卡可以从团队进度定位，已完成的回执不会重复出现操作按钮", () => {
    const props = { gateId: "g1", question: "确认方案", options: [{ key: "A", label: "沿用原方案" }], onResolve: vi.fn() };
    const html = renderToStaticMarkup(<GroupGateCard {...props} />);
    expect(html).toContain('id="group-gate-g1"');
    expect(html).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(<GroupGateCard {...props} fallbackStatus="resolved" />)).not.toContain("<button");
  });

  it("群聊导航扁平化渲染群头像拼图、未读点与行内更多菜单，不再展开嵌套对话（AC-05/06/GC-V01）", () => {
    const store = createGroupStreamStore();
    const bots = new Map([
      ["bot_1", { id: "bot_1", name: "架构师", avatar: "shield" }],
      ["bot_2", { id: "bot_2", name: "前端工程", avatar: "" }]
    ]) as unknown as Map<string, import("../../lib/workspace-types").BotInfo>;
    const collab = {
      groups: [{
        id: "grp_1",
        name: "架构组",
        projectPath: "/repo/ocira",
        isolation: "worktree" as const,
        memberIds: ["bot_1", "bot_2"],
        defaultThreadId: "gth_grp_1",
        createdAt: 1000,
        updatedAt: 2000
      }],
      threads: {
        grp_1: [
          { id: "gth_topic", groupId: "grp_1", title: "性能优化专题", isDefault: false, messageCount: 2, lastMessagePreview: "已完成首轮分析", createdAt: 1500, updatedAt: 2000, lastMessageAt: 2000 },
          { id: "gth_grp_1", groupId: "grp_1", title: "主对话", isDefault: true, messageCount: 5, createdAt: 1000, updatedAt: 1800, lastMessageAt: 1800 }
        ]
      },
      streams: store,
      statuses: {}
    } as unknown as CollabApi;

    const html = renderToStaticMarkup(
      <GroupNavigation
        collab={collab}
        bots={bots}
        activeId="grp_1"
        unreadGroupIds={new Set(["grp_1"])}
        mode="chat"
        collapsed={false}
        onToggle={vi.fn()}
        onCreate={vi.fn()}
        onSelect={vi.fn()}
        onMode={vi.fn()}
      />
    );
    expect(html).toContain("架构组");
    expect(html).toContain("已完成首轮分析");
    // 成员拼图头像（2 人左右分档）
    expect(html).toContain('data-group-avatar="true"');
    expect(html).toContain('data-layout="pair"');
    // 扁平化：无展开箭头、无嵌套对话列表、无行内新建对话图标
    expect(html).not.toContain("gc-group-chevron");
    expect(html).not.toContain("gc-threads");
    expect(html).not.toContain("性能优化专题");
    expect(html).not.toContain('aria-label="在架构组中新开对话"');
    // 行内更多按钮为 44×44 热区（GC-V01），含未读点
    expect(html).toContain('class="gc-touch-btn"');
    expect(html).toContain('aria-label="更多操作 架构组"');
    expect(html).toContain("gc-unread-dot");
    expect(html).toContain('placeholder="搜索群聊"');

    // 空群列表统一文案（PRD §5.4）
    const emptyCollab = { ...collab, groups: [] } as unknown as CollabApi;
    const emptyHtml = renderToStaticMarkup(
      <GroupNavigation
        collab={emptyCollab}
        bots={bots}
        activeId={null}
        mode="chat"
        collapsed={false}
        onToggle={vi.fn()}
        onCreate={vi.fn()}
        onSelect={vi.fn()}
        onMode={vi.fn()}
      />
    );
    expect(emptyHtml).toContain("还没有群聊，点击右上角新建");
  });
});
