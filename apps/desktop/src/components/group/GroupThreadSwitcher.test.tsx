import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GroupThreadSwitcher, validateThreadTitle } from "./GroupThreadSwitcher";
import { GroupHistorySearch } from "./GroupHistorySearch";
import type { GroupThreadInfo } from "../../lib/workspace-types";

const sampleThreads: GroupThreadInfo[] = [
  {
    id: "gth_main",
    groupId: "grp_1",
    title: "主对话",
    isDefault: true,
    messageCount: 5,
    lastMessagePreview: "主对话消息",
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
    lastMessagePreview: "等待最终审批",
    createdAt: 1500,
    updatedAt: 4000,
    lastMessageAt: 4000
  }
];

describe("GroupThreadSwitcher 顶部对话下拉与重命名校验", () => {
  it("按 PRD §5.4 / GC-V07 校验 0 / 空白 / 1 / 60 / 61 字符标题", () => {
    expect(validateThreadTitle("")).toEqual({ ok: false, error: "对话标题不能为空" });
    expect(validateThreadTitle("   \t\n ")).toEqual({ ok: false, error: "对话标题不能为空" });
    expect(validateThreadTitle("A")).toEqual({ ok: true, value: "A" });
    const sixty = "测".repeat(60);
    expect(validateThreadTitle(` ${sixty} `)).toEqual({ ok: true, value: sixty });
    expect(validateThreadTitle("测".repeat(61))).toEqual({ ok: false, error: "标题不能超过 60 个字符" });
  });

  it("触发器展示当前对话标题与执行状态点，展开后按最近活跃倒序渲染、带未读与 44×44 行操作（AC-07/13/GC-V01）", () => {
    const html = renderToStaticMarkup(
      <GroupThreadSwitcher
        groupId="grp_1"
        threads={sampleThreads}
        activeThread={sampleThreads[1]!}
        messagesByThread={{}}
        bots={new Map()}
        unreadThreadIds={new Set(["gth_main", "gth_rel"])}
        statusByThread={{
          gth_rel: { kind: "attention", label: "待审批" },
          gth_main: { kind: "completed", label: "已完成" }
        }}
        busyThreadIds={new Set(["gth_rel"])}
        initialOpen
        onSelectThread={vi.fn()}
        onLocateMessage={vi.fn()}
        onCreateThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
      />
    );

    // 触发器包含标题、状态提示和展开状态
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("当前对话：发布回归验收，待审批，切换群内对话");
    expect(html).toContain("仅搜索对话标题和已加载消息");
    expect(html).toContain('placeholder="搜索本群对话与消息"');
    // 排序：发布回归验收（4000）排在主对话（2000）之前（Q2）
    expect(html.indexOf("管理对话 发布回归验收")).toBeLessThan(html.indexOf("管理对话 主对话"));
    // 44×44 触控热区类（GC-V01）
    expect(html).toContain("gc-touch-btn gc-switcher-more");
    // 状态标签与固定底部新建
    expect(html).toContain("待审批");
    expect(html).toContain("已完成");
    expect(html).toContain("gc-switcher-create-btn");
    // 当前对话不显示未读点，仅非当前的主对话显示未读
    expect(html.match(/gc-unread-dot/g)).toHaveLength(1);
  });

  it("空列表与搜索无结果 / 搜索失败文案区分清晰（PRD §5.4 / §6.7）", () => {
    const emptyList = renderToStaticMarkup(
      <GroupThreadSwitcher
        groupId="grp_1"
        threads={[]}
        activeThread={null}
        messagesByThread={{}}
        bots={new Map()}
        unreadThreadIds={new Set()}
        statusByThread={{}}
        busyThreadIds={new Set()}
        initialOpen
        onSelectThread={vi.fn()}
        onLocateMessage={vi.fn()}
        onCreateThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
      />
    );
    expect(emptyList).toContain("还没有对话，点击下方新对话开始");

    const noHit = renderToStaticMarkup(
      <GroupHistorySearch
        query="不存在"
        hits={[]}
        activeIndex={0}
        onHoverIndex={vi.fn()}
        onSelectHit={vi.fn()}
      />
    );
    expect(noHit).toContain("没有找到相关对话或消息");

    const errHtml = renderToStaticMarkup(
      <GroupHistorySearch
        query="回归"
        hits={[]}
        activeIndex={0}
        error="timeout"
        onRetry={vi.fn()}
        onHoverIndex={vi.fn()}
        onSelectHit={vi.fn()}
      />
    );
    expect(errHtml).toContain("搜索暂时不可用，请重试");
    expect(errHtml).not.toContain("没有找到相关对话或消息");
  });
});
