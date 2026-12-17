import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { MemorySummaryInsight, MemorySummarySource } from "@myagent/protocol-sdk";
import { setLanguage } from "../lib/i18n";
import { MemorySummaryEvidence } from "./MemorySummaryEvidence";

const task: MemorySummarySource = { kind: "task", id: "task_a", turn: 2, completedAt: 1000 };
const chat: MemorySummarySource = { kind: "chat", id: "cs_b", turn: 7, completedAt: 2000 };
function render(insight?: MemorySummaryInsight) {
  const sources = [task, insight?.kind === "verification" ? { ...task, id: "task_c" } : chat];
  return renderToStaticMarkup(<MemorySummaryEvidence evidence={{ kind: "session-summary", sources, insight }} />);
}

afterEach(() => setLanguage("zh"));

describe("project summary evidence", () => {
  it("distinguishes a past decision from a discarded approach without claiming a test was executed", () => {
    const choice = render({ kind: "decision", topic: "依赖管理", choice: "pnpm", rationale: "节省磁盘空间" });
    for (const text of ["已选方案", "依赖管理", "pnpm", "节省磁盘空间", "任务 task_a，第 2 轮", "对话 cs_b，消息 7"]) {
      expect(choice).toContain(text);
    }
    expect(choice).not.toMatch(/<code|历史记录|曾放弃的方案/);
    const avoided = render({ kind: "ruled-out", topic: "测试工具", choice: "Jest", reason: "与现有配置不兼容" });
    expect(avoided).toContain("曾放弃的方案");
    expect(avoided).toContain("与现有配置不兼容");
    expect(avoided).not.toMatch(/已选方案|<code|验证方法/);
    expect(avoided).toContain("不显示对话原文");
    expect(avoided).not.toContain("<details open");
  });
  it("presents a command as historical, inert evidence only", () => {
    const result = render({ kind: "verification", check: "pnpm run typecheck", purpose: "类型检查" });
    expect(result).toContain("pnpm run typecheck</code>");
    expect(result).toContain("在 2 个来源任务中通过，不代表当前版本已通过");
    expect(result).toContain("不会自动运行");
    expect(result).not.toMatch(/<button|<a |已选方案|曾放弃的方案/);
  });
  it("keeps old preferences unclassified with the original source trail", () => {
    const old = render();
    expect(old).toContain("核对来源");
    expect(old).toContain("cs_b");
    expect(old).not.toMatch(/<code|当时的原因|历史记录/);
  });
  it("localizes both the reading guide and structured evidence in English", () => {
    setLanguage("en");
    const html = render({ kind: "ruled-out", topic: "列表加载", choice: "全量加载", reason: "首屏卡顿" });
    for (const text of ["Previously ruled out", "List loading", "Loading all items", "Sluggish initial load", "Review sources"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/memory\.(insight|summary)\./);
  });
});

describe("single-session evidence", () => {
  const incident = { kind: "incident", topic: "对话上下文", symptom: "8K 首轮报错", cause: "工具定义过大", remedy: "按需加载工具" } as const;
  it("identifies the user's report without presenting it as verification or multiple confirmations", () => {
    const html = renderToStaticMarkup(<MemorySummaryEvidence evidence={{ kind: "session-summary", sources: [chat], insight: incident }} />);
    for (const text of ["8K 首轮报错", "工具定义过大", "按需加载工具", "不代表当前版本已经修复", "核对来源 · 1"]) expect(html).toContain(text);
    expect(html).not.toMatch(/已通过|相同的选择|<code|<button/);
    setLanguage("en");
    expect(render(incident)).toContain("Oversized tool definitions");
  });
});
