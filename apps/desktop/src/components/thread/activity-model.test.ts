import { describe, expect, it } from "vitest";
import { appendNodeSteps, type NodeStep } from "../../lib/workspace-types";
import {
  buildActivityEntries,
  buildCodexEntries,
  classifyToolLabel,
  describeActionGroup,
  describeCurrentActivity,
  describeExplore,
  extractThinkingHeadline,
  formatDuration,
  shortenTarget,
  splitFinalAnswer,
  summarizeSteps,
  visionSummaryPreview
} from "./activity-model";
import { __test as mdTest } from "./Markdown";

describe("thread activity model", () => {
  it("classifies engine tool labels into structured categories", () => {
    expect(classifyToolLabel("读取文件 apps/desktop/src/App.tsx")).toEqual({
      category: "read",
      doneVerb: "读取",
      activeVerb: "正在读取",
      target: "apps/desktop/src/App.tsx"
    });
    expect(classifyToolLabel("执行命令 pnpm test")).toEqual({
      category: "command",
      doneVerb: "运行",
      activeVerb: "正在运行",
      target: "pnpm test"
    });
    expect(classifyToolLabel("修改文件 src/index.ts")).toEqual({
      category: "edit",
      doneVerb: "编辑",
      activeVerb: "正在编辑",
      target: "src/index.ts"
    });
    expect(classifyToolLabel("调用工具 custom_tool（foo）")).toEqual({
      category: "other",
      doneVerb: "调用 custom_tool",
      activeVerb: "正在调用 custom_tool",
      target: "foo"
    });
  });

  it("groups consecutive read/list/search tools into an explore entry while keeping edits and commands separate", () => {
    const steps: NodeStep[] = [
      { kind: "thinking", text: "先看代码", startedAt: 1000, endedAt: 2000 },
      { kind: "tool", label: "读取文件 a.ts", status: "completed", startedAt: 2000, endedAt: 2100 },
      { kind: "tool", label: "浏览目录 src", status: "completed", startedAt: 2100, endedAt: 2200 },
      { kind: "tool", label: "检索内容 foo", status: "completed", startedAt: 2200, endedAt: 2300 },
      { kind: "tool", label: "修改文件 a.ts", status: "completed", startedAt: 2300, endedAt: 2600 },
      { kind: "tool", label: "执行命令 pnpm test", status: "completed", startedAt: 2600, endedAt: 4000 },
      { kind: "text", text: "全部完成", startedAt: 4000, endedAt: 4500 }
    ];
    const entries = buildActivityEntries(steps);
    expect(entries.map((e) => e.kind)).toEqual(["thinking", "explore", "tool", "tool", "text"]);
    if (entries[1].kind === "explore") {
      expect(entries[1].tools).toHaveLength(3);
      expect(describeExplore(entries[1].tools)).toBe("1 个文件 · 1 个目录 · 1 次检索");
    }
    expect(summarizeSteps(steps)).toBe("读取 1 个文件 · 检索 2 次 · 编辑 1 个文件 · 运行 1 条命令");
  });

  it("splits final answer from intermediate narration after the last tool call", () => {
    const steps: NodeStep[] = [
      { kind: "text", text: "我先检查配置文件。", startedAt: 1000, endedAt: 1200 },
      { kind: "tool", label: "读取文件 package.json", status: "completed", startedAt: 1200, endedAt: 1400 },
      { kind: "text", text: "已核对完毕，一切正常。", startedAt: 1400, endedAt: 1600 }
    ];
    const { processSteps, finalText } = splitFinalAnswer(steps);
    expect(finalText).toBe("已核对完毕，一切正常。");
    expect(processSteps).toHaveLength(2);
    expect(processSteps[0].kind).toBe("text");
    expect(processSteps[1].kind).toBe("tool");
  });

  it("handles parallel tool calls with toolCallId and toolStatus in appendNodeSteps", () => {
    let steps: NodeStep[] = [];
    steps = appendNodeSteps(steps, { ts: 1000, thinkingChunk: "并行读取" });
    steps = appendNodeSteps(steps, { ts: 1500, phase: "读取文件 a.ts", toolCallId: "c1" });
    steps = appendNodeSteps(steps, { ts: 1510, phase: "读取文件 b.ts", toolCallId: "c2" });
    expect(steps).toHaveLength(3);
    expect(steps[0].endedAt).toBe(1500);
    // 并行工具 c1 在 c2 启动时保持 running，直到收到对应 tool-result
    expect(steps[1].kind === "tool" && steps[1].status).toBe("running");
    expect(steps[2].kind === "tool" && steps[2].status).toBe("running");

    steps = appendNodeSteps(steps, { ts: 1800, toolCallId: "c1", toolStatus: "completed" });
    steps = appendNodeSteps(steps, { ts: 1900, toolCallId: "c2", toolStatus: "failed" });
    expect(steps[1].kind === "tool" && steps[1].status).toBe("completed");
    expect(steps[2].kind === "tool" && steps[2].status).toBe("failed");
  });

  it("describes current live activity, shortens paths, and formats durations", () => {
    expect(
      describeCurrentActivity([
        { kind: "tool", label: "读取文件 apps/desktop/src/components/TaskThread.tsx", status: "running", startedAt: 1000 }
      ])
    ).toBe("正在读取 …/components/TaskThread.tsx");
    expect(shortenTarget("a/b/c/d.ts")).toBe("…/c/d.ts");
    expect(formatDuration(500)).toBe("<1s");
    expect(formatDuration(12_000)).toBe("12s");
    expect(formatDuration(133_000)).toBe("2m 13s");
  });

  it("parses streaming-safe markdown including unclosed fences, tables, quotes, and task lists", () => {
    const blocks = mdTest.parseBlocks(
      [
        "# 标题",
        "",
        "> 引用段落",
        "",
        "| 列A | 列B |",
        "| --- | ---: |",
        "| 1 | 2 |",
        "",
        "- [x] 已完成",
        "- [ ] 待办",
        "",
        "```ts",
        "const x = 1;"
      ].join("\n")
    );
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "quote", "table", "list", "code"]);
    const code = blocks[4];
    expect(code.kind === "code" && code.open).toBe(true);
    expect(code.kind === "code" && code.lang).toBe("ts");
  });

  it("groups consecutive tools into Codex-style compact action rows interleaved with narration", () => {
    const steps: NodeStep[] = [
      { kind: "tool", label: "修改文件 src/a.ts", status: "completed", startedAt: 1000, endedAt: 1200 },
      { kind: "tool", label: "执行命令 pnpm test", status: "completed", startedAt: 1200, endedAt: 1500 },
      { kind: "text", text: "已经修复并验证通过。", startedAt: 1500, endedAt: 1700 },
      { kind: "tool", label: "读取文件 src/b.ts", status: "completed", startedAt: 1700, endedAt: 1800 },
      { kind: "tool", label: "执行命令 pnpm build", status: "completed", startedAt: 1800, endedAt: 2100 },
      { kind: "thinking", text: "**Reviewing bot SVG requirements**\nChecking sizes and colors.", startedAt: 2100 }
    ];
    const entries = buildCodexEntries(steps);
    expect(entries.map((e) => e.kind)).toEqual(["action-group", "text", "action-group", "thinking"]);
    if (entries[0].kind === "action-group") {
      expect(entries[0].primaryCategory).toBe("edit");
      expect(entries[0].summary).toBe("编辑了文件运行了命令");
    }
    if (entries[2].kind === "action-group") {
      expect(entries[2].primaryCategory).toBe("read");
      expect(entries[2].summary).toBe("已读取文件运行了命令");
    }
    expect(
      describeActionGroup([{ kind: "tool", label: "执行命令 pnpm test", status: "completed", startedAt: 1, endedAt: 2 }]).summary
    ).toBe("运行了命令");
    expect(extractThinkingHeadline("**Reviewing bot SVG requirements**\nChecking sizes and colors.")).toBe(
      "Reviewing bot SVG requirements"
    );
  });

  it("renders a compact one-line preview for the visual analysis", () => {
    const summary = [
      "【附件图片分析（视觉模型产出，共 3 张）】",
      "",
      "## 图一｜代码变更面板顶部工具条",
      "",
      "**布局问题（可直接定位）**",
      "- 40 位完整 SHA 文本溢出，压到「应用」按钮下面。"
    ].join("\n");
    expect(visionSummaryPreview(summary)).toBe("图一｜代码变更面板顶部工具条");
    expect(visionSummaryPreview("**重点** `code` [链接](https://example.com) 其余说明", 12)).toBe("重点 code 链接…");
    expect(visionSummaryPreview("\n\n")).toBe("");
  });
});
