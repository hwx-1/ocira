import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupDispatchTargetBar } from "./GroupDispatchTargetBar";

const noop = () => {};
const members = [
  { id: "a", name: "Alpha", enabled: true },
  { id: "b", name: "Beta", enabled: true },
  { id: "c", name: "Paused", enabled: false }
];
const render = (
  selected: string[],
  mode: "chat" | "task" = "task",
  disabled = false,
  isolation: "local" | "worktree" = "local"
) => renderToStaticMarkup(
  <GroupDispatchTargetBar members={members} selected={selected} mode={mode} isolation={isolation} disabled={disabled} onToggle={noop} onToggleAll={noop} />
);

describe("群聊成员多选条", () => {
  it("有总控时默认由总控安排，不提示派给首位成员", () => {
    const html = renderToStaticMarkup(<GroupDispatchTargetBar members={members} selected={[]} mode="task"
      coordinatorId="b" disabled={false} onToggle={noop} onToggleAll={noop} />);
    expect(html).toContain("由总控安排分工和验收");
    expect(html).not.toContain("首位成员");
  });

  it("只列出启用成员，选中项带 aria-pressed 与勾选标记，且按群执行位置提示共享分支或独立工作树", () => {
    const markup = render(["b"], "task");
    expect(markup).toContain("选择 Beta");
    expect(markup).toContain("✓ Beta");
    expect(markup).not.toContain("Paused");
    expect(markup).toContain('aria-label="选择 Alpha"');
    expect(markup).toMatch(/aria-label="选择 Beta"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="选择 Beta"/);
    expect(markup).toContain("已选 1 位：Beta（并行派发，直连当前分支）");

    const wtMarkup = render(["b"], "task", false, "worktree");
    expect(wtMarkup).toContain("已选 1 位：Beta（并行派发，每人独立工作树）");
  });

  it("全部选中时「全部成员」高亮；讨论态提示形成结论后自动派活", () => {
    const all = render(["a", "b"], "chat");
    expect(all).toContain("已选 2 位：Alpha、Beta（先讨论，结论出来后自动并行派活）");
    expect(all).toMatch(/aria-pressed="true"[^>]*>.*全部成员/s);
    expect(render([], "chat")).toContain("形成结论后自动派活");
    expect(render([], "task")).toContain("未选成员：按 @ 指定，或默认派给首位成员");
  });

  it("禁用态下所有按钮禁用", () => {
    const markup = render(["a"], "task", true);
    expect(markup).toContain('disabled=""');
    expect(markup).not.toMatch(/<button(?![^>]*disabled)[^>]*>全部成员/);
  });
});
