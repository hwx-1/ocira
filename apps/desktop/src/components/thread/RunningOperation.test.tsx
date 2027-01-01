import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { NodeState } from "../../lib/workspace-types";
import { RunningOperation } from "./RunningOperation";

const node = (id: string, start: number, end: number, dependsOn: string[] = []): NodeState => ({
  nodeId: id, expertId: id, title: "任务 " + id, status: "completed", dependsOn,
  startedAt: start, completedAt: end, phases: [], thinking: "private thought", output: "terminal output", resultText: "unfiltered text"
});

it("presents the public command once and keeps its directory available in full", () => {
  const html = renderToStaticMarkup(<RunningOperation node={node("verify", 21, 25)}
    tool={{ kind: "tool", startedAt: 21, label: "执行命令 pnpm test", status: "running" }}
    workspace="/project/apps/desktop" inspect={vi.fn()} />);
  expect(html).toContain("<code>pnpm test</code>");
  expect(html).toContain('title="/project/apps/desktop"');
  expect(html).not.toContain("停止");
  expect(html).not.toMatch(/private thought|terminal output|unfiltered text/);
});
