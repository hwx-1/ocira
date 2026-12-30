import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { NodeState } from "../../lib/workspace-types";
import { ExecutionTimeline, RunningOperation } from "./ExecutionTimeline";

const node = (id: string, start: number, end: number, dependsOn: string[] = []): NodeState => ({
  nodeId: id, expertId: id, title: "任务 " + id, status: "completed", dependsOn,
  startedAt: start, completedAt: end, phases: [], thinking: "private thought", output: "terminal output", resultText: "unfiltered text"
});

it("shows the common predecessor and parallel assignments without echoing raw output or serial checks", () => {
  const lead = { ...node("lead", 5, 10), phases: ["已定位入口"] };
  const nodes = [lead, node("dev", 10, 20, ["lead"]), node("qa", 12, 18, ["lead"]), node("verify", 21, 25, ["qa", "dev"])];
  const render = () => renderToStaticMarkup(<ExecutionTimeline nodes={nodes} live expertName={id => "负责人 " + id}
    inspect={vi.fn()} steps={{ open: false, toggle: vi.fn() }} />);
  const html = render();
  expect(html).toContain("已定位入口");
  expect(html).toContain("并行任务");
  expect(html).toContain("负责人 dev");
  expect(html).toContain("任务 qa");
  expect(html).not.toMatch(/任务 verify|private thought|terminal output|unfiltered text/);
  nodes[2].dependsOn = [];
  expect(render()).not.toContain("已定位入口");
});

it("presents the public command once and keeps its directory available in full", () => {
  const html = renderToStaticMarkup(<RunningOperation node={node("verify", 21, 25)}
    tool={{ kind: "tool", startedAt: 21, label: "执行命令 pnpm test", status: "running" }}
    workspace="/project/apps/desktop" inspect={vi.fn()} stop={vi.fn()} />);
  expect(html).toContain("<code>pnpm test</code>");
  expect(html).toContain('title="/project/apps/desktop"');
  expect(html).toContain("停止");
  expect(html).not.toMatch(/private thought|terminal output|unfiltered text/);
});
