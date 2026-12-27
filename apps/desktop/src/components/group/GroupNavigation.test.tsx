import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GroupTabs } from "./GroupNavigation";
import { GroupComposerActions } from "./GroupComposerActions";
import { GroupGateCard } from "./GroupGateCard";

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
  });

  it("待确认卡可以从团队进度定位，已完成的回执不会重复出现操作按钮", () => {
    const props = { gateId: "g1", question: "确认方案", options: [{ key: "A", label: "沿用原方案" }], onResolve: vi.fn() };
    const html = renderToStaticMarkup(<GroupGateCard {...props} />);
    expect(html).toContain('id="group-gate-g1"');
    expect(html).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(<GroupGateCard {...props} fallbackStatus="resolved" />)).not.toContain("<button");
  });
});
