import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComposerActionButton } from "./ComposerActionButton";
import type { ComposerAction } from "../lib/composer-control";

const render = (action: ComposerAction, label: string) =>
  renderToStaticMarkup(<ComposerActionButton action={action} label={label} onClick={() => {}} />);

describe("三合一操作键（同一个按钮三种状态）", () => {
  it("idle：↑ 发送，aria-label 指向发送，无 aria-pressed", () => {
    const html = render({ state: "idle", icon: "send", disabled: false, voice: false, busy: false }, "派发任务");
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-icon="send"');
    expect(html).toContain('aria-label="派发任务"');
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("data-voice-entry");
  });

  it("idle 空输入：麦克风图标并标记为唯一语音入口", () => {
    const html = render({ state: "idle", icon: "mic", disabled: false, voice: true, busy: false }, "语音输入");
    expect(html).toContain('data-icon="mic"');
    expect(html).toContain('data-voice-entry="true"');
    expect(html).toContain('aria-label="语音输入"');
  });

  it("idle 不可发送：disabled + aria-label 仍指向发送", () => {
    const html = render({ state: "idle", icon: "send", disabled: true, voice: false, busy: false }, "续跑任务");
    expect(html).toContain("disabled");
    expect(html).toContain('aria-label="续跑任务"');
  });

  it("streaming：■ 停止方块，aria-label 指向停止生成", () => {
    const html = render({ state: "streaming", icon: "stop", disabled: false, voice: false, busy: false }, "停止生成");
    expect(html).toContain('data-state="streaming"');
    expect(html).toContain('data-icon="stop"');
    expect(html).toContain('aria-label="停止生成"');
    expect(html).not.toContain("disabled");
  });

  it("recording：波形 + aria-pressed，提示点击停止录音", () => {
    const html = render({ state: "recording", icon: "waveform", disabled: false, voice: true, busy: false }, "停止录音");
    expect(html).toContain('data-state="recording"');
    expect(html).toContain('data-icon="waveform"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-voice-entry="true"');
    expect(html).toContain('aria-label="停止录音"');
    expect(html).toContain('title="停止录音"');
    expect(html).not.toContain("disabled");
  });

  it("recording 的识别中分支：spinner + aria-busy + disabled", () => {
    const html = render({ state: "recording", icon: "spinner", disabled: true, voice: true, busy: true }, "正在识别…");
    expect(html).toContain('data-state="recording"');
    expect(html).toContain('data-icon="spinner"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("disabled");
    expect(html).toContain('aria-label="正在识别…"');
  });

  it("三态共用同一个按钮元素（class 固定，靠 data-state 切换样式）", () => {
    const states: ComposerAction[] = [
      { state: "idle", icon: "send", disabled: false, voice: false, busy: false },
      { state: "streaming", icon: "stop", disabled: false, voice: false, busy: false },
      { state: "recording", icon: "waveform", disabled: false, voice: true, busy: false }
    ];
    for (const action of states) {
      expect(render(action, "x").startsWith('<button type="button" class="oc-action-btn"')).toBe(true);
    }
  });
});
