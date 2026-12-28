import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupGateCard } from "./GroupGateCard";

const noop = async () => {};

describe("GroupGateCard 群聊决策门交互卡片", () => {
  it("文件转交明确展示范围，确认动作和普通决策分开", () => {
    const props = { gateId: "handoff_a", question: "转交给设计\n仅可写入 docs/dialog.svg",
      options: [{ key: "start", label: "启动" }], handoff: true, requestText: "依据约定绘制 <svg>", onResolve: noop };
    const card = renderToStaticMarkup(<GroupGateCard {...props} />);
    expect(card).toContain("仅可写入 docs/dialog.svg");
    expect(card).toContain("按以上范围启动");
    expect(card).toContain("取消转交");
    expect(card).toContain("依据约定绘制 &lt;svg&gt;");
    expect(card).not.toContain("唤醒");
    expect(card).not.toContain("<input");
    expect(renderToStaticMarkup(<GroupGateCard {...props} fallbackStatus="resolved" />)).toContain("文件转交已启动");
  });
  it("待拍板态渲染所有选项与确认/驳回按钮，决断态收敛为紧凑回执", () => {
    const options = [
      { key: "A", label: "采用统一事件总线", description: "前后端复用同一协议" },
      { key: "B", label: "仅保留兼容层", description: "改动最小" }
    ];

    const pendingHtml = renderToStaticMarkup(
      <GroupGateCard
        gateId="gate_1"
        question="是否切换到统一事件总线？"
        options={options}
        authorName="首席架构师"
        onResolve={noop}
      />
    );
    expect(pendingHtml).toContain("决策门 · 等待拍板");
    expect(pendingHtml).toContain("是否切换到统一事件总线？");
    expect(pendingHtml).toContain("采用统一事件总线");
    expect(pendingHtml).toContain("确认方案 A 并唤醒继续");
    expect(pendingHtml).toContain("驳回调整");

    const resolvedHtml = renderToStaticMarkup(
      <GroupGateCard
        gateId="gate_1"
        question="是否切换到统一事件总线？"
        options={options}
        fallbackStatus="resolved"
        fallbackSelected="A"
        fallbackNote="直接推进"
        onResolve={noop}
      />
    );
    expect(resolvedHtml).toContain("决策门已拍板");
    expect(resolvedHtml).toContain("A. 采用统一事件总线");
    expect(resolvedHtml).toContain("直接推进");
    expect(resolvedHtml).not.toContain("驳回调整");
  });
});
