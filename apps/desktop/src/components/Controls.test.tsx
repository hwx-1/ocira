import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChoiceField, ChoiceCheck, ValueSlider, TaskProgress } from "./Controls";
import { ColorField } from "./ColorField";
import { DateField } from "./DateField";
import { EphemeralSwarmCard } from "./EphemeralSwarmCard";
import type { EphemeralBoardTaskView } from "../lib/workspace-types";

const noop = () => {};

describe("desktop controls", () => {
  it("keeps an explicit blank choice and disables a menu with no options", () => {
    const menu = renderToStaticMarkup(<ChoiceField aria-label="负责人" value="" options={[["", "待认领"], ["bot", "小满"]]}
      placeholder="请选择" onChange={noop} />);
    expect(menu).toContain('aria-haspopup="menu"');
    expect(menu).toContain("待认领");
    expect(menu).not.toContain("请选择");
    const empty = renderToStaticMarkup(<ChoiceField value="" options={[]} placeholder="暂无成员" onChange={noop} />);
    expect(empty).toContain("暂无成员");
    expect(empty).toMatch(/<button[^>]*disabled=/);
  });

  it("uses authored popovers, a mixed checkbox and a labelled slider", () => {
    const html = renderToStaticMarkup(<>
      <ChoiceCheck aria-label="所有项目" checked="indeterminate" onChange={noop} />
      <ValueSlider label="字号" value={11} max={16} onChange={noop} />
      <ColorField label="强调色" value="#ff6a4a" onChange={noop} />
      <DateField label="有效期" value="" disabled={false} onChange={noop} />
    </>);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="mixed"/);
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuenow="11"');
    expect(html).toContain('aria-label="字号"');
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<select\b|type="(?:range|datetime-local|color)"/);
  });

  it("does not imply a percentage when a measurement is missing or out of range", () => {
    for (const value of [undefined, NaN, Infinity, -1, 101]) {
      expect(renderToStaticMarkup(<TaskProgress label="检查" state="running" value={value} />)).toBe("");
    }
    const zero = renderToStaticMarkup(<TaskProgress label="检查" state="running" value={0} />);
    expect(zero).toContain('aria-valuenow="0"');
  });

  it("shows measured subtask progress without giving a failed task a full bar", () => {
    const task = (status: EphemeralBoardTaskView["status"], percent?: number) =>
      renderToStaticMarkup(<EphemeralSwarmCard swarm={{
        agents: [], destroyed: false, destroyedCount: 0, tasks: [{
          id: "one", title: "检查", publisherAgentId: "main", dependsOn: [], status,
          progress: [{ phase: "test", summary: "检查边界", percent }]
        }]
      }} />);
    expect(task("failed", 100)).not.toContain('role="progressbar"');
    expect(task("failed", 27)).toContain('data-phase="failed"');
    expect(task("running", 52)).toContain('aria-valuenow="52"');
    expect(task("running")).not.toContain('role="progressbar"');
    expect(task("completed", 52)).toContain('aria-valuenow="100"');
    expect(task("cancelled", 12)).not.toContain('role="progressbar"');
  });
});
