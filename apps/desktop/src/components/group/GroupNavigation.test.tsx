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
      canMention canPick picking selected={2} busy disabled={false} empty={false}
      permissions={<span>工作区可写</span>} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onSend={vi.fn()} />);
    for (const name of ["提及成员", "调用技能", "发送消息"]) {
      const tag = html.match(new RegExp('<button[^>]*aria-label="' + name + '"[^>]*>'))?.[0];
      expect(tag).toContain('disabled=""');
    }
    expect(html).toContain("工作区可写");
    expect(html).toContain("成员 2");

    const autoTask = renderToStaticMarkup(<GroupComposerActions task={false} effectiveTask autoSwitched coordinator automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onSend={vi.fn()} />);
    expect(autoTask).toContain("立即开工 · 自动");
    expect(autoTask).toContain('aria-pressed="true"');

    const autoChat = renderToStaticMarkup(<GroupComposerActions task effectiveTask={false} autoSwitched coordinator={false} automatic saving={false}
      canMention canPick picking={false} selected={0} busy={false} disabled={false} empty={false}
      permissions={null} onMode={vi.fn()} onAuto={vi.fn()}
      onPick={vi.fn()} onInsert={vi.fn()} onSend={vi.fn()} />);
    expect(autoChat).toContain("群内讨论 · 自动");
  });

  it("待确认卡可以从团队进度定位，已完成的回执不会重复出现操作按钮", () => {
    const props = { gateId: "g1", question: "确认方案", options: [{ key: "A", label: "沿用原方案" }], onResolve: vi.fn() };
    const html = renderToStaticMarkup(<GroupGateCard {...props} />);
    expect(html).toContain('id="group-gate-g1"');
    expect(html).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(<GroupGateCard {...props} fallbackStatus="resolved" />)).not.toContain("<button");
  });

  it("群聊导航按群展开多个对话，高亮当前对话并仅允许删除非默认对话", () => {
    const store = createGroupStreamStore();
    const collab = {
      groups: [{
        id: "grp_1",
        name: "架构组",
        projectPath: "/repo/ocira",
        isolation: "worktree" as const,
        memberIds: ["bot_1"],
        defaultThreadId: "gth_grp_1",
        createdAt: 1000,
        updatedAt: 2000
      }],
      threads: {
        grp_1: [
          { id: "gth_topic", groupId: "grp_1", title: "性能优化专题", isDefault: false, messageCount: 2, createdAt: 1500, updatedAt: 2000 },
          { id: "gth_grp_1", groupId: "grp_1", title: "主对话", isDefault: true, messageCount: 5, createdAt: 1000, updatedAt: 1800 }
        ]
      },
      streams: store,
      statuses: {}
    } as unknown as CollabApi;

    const html = renderToStaticMarkup(
      <GroupNavigation
        collab={collab}
        bots={new Map()}
        activeId="grp_1"
        activeThreadId="gth_topic"
        mode="chat"
        collapsed={false}
        onToggle={vi.fn()}
        onCreate={vi.fn()}
        onSelect={vi.fn()}
        onSelectThread={vi.fn()}
        onCreateThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onMode={vi.fn()}
      />
    );
    expect(html).toContain("架构组");
    expect(html).toContain("性能优化专题");
    expect(html).toContain("主对话");
    expect(html).toContain('aria-label="在架构组中新开对话"');
    expect(html).toContain('aria-label="删除对话 性能优化专题"');
    expect(html).not.toContain('aria-label="删除对话 主对话"');
    expect(html.match(/class="gc-thread"[^>]*aria-current="true"/g)).toHaveLength(1);
  });
});
