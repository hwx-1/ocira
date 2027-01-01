import { describe, expect, it } from "vitest";
import { composerControl, composerAction, type ComposerActionInput } from "./composer-control";

const base: ComposerActionInput = {
  busy: false,
  voice: "idle",
  canSend: true,
  submitting: false,
  hasDraft: true,
  locked: false
};

describe("发送键 / 停止键合并", () => {
  it("空闲时是发送键", () => {
    expect(composerControl({ busy: false })).toBe("send");
  });

  it("执行中始终是停止键（回车只做排队，停止只能鼠标点击按钮）", () => {
    expect(composerControl({ busy: true })).toBe("stop");
  });
});

describe("三合一操作键（发送 / 停止生成 / 录音识别）", () => {
  it("有内容且可发送：idle + ↑ 发送，可点击", () => {
    expect(composerAction(base)).toEqual({
      state: "idle",
      icon: "send",
      disabled: false,
      voice: false,
      busy: false
    });
  });

  it("有内容但不可发送（模型/权限/附件未就绪）：idle + 置灰禁用，不再显示语音入口", () => {
    const action = composerAction({ ...base, canSend: false });
    expect(action).toMatchObject({ state: "idle", icon: "send", disabled: true, voice: false });
  });

  it("空输入：同一按钮承担唯一语音入口（麦克风），不置灰", () => {
    const action = composerAction({ ...base, hasDraft: false, canSend: false });
    expect(action).toMatchObject({ state: "idle", icon: "mic", disabled: false, voice: true });
  });

  it("输入区被整体禁用时空输入的语音入口随之禁用", () => {
    expect(composerAction({ ...base, hasDraft: false, canSend: false, locked: true }).disabled).toBe(true);
  });

  it("任务执行中：streaming + ■ 停止生成，语音空闲", () => {
    const action = composerAction({ ...base, busy: true, hasDraft: false, canSend: false });
    expect(action).toMatchObject({ state: "streaming", icon: "stop", disabled: false, voice: false });
  });

  it("录音中：recording + 波形，可点击停止", () => {
    const action = composerAction({ ...base, voice: "recording" });
    expect(action).toEqual({ state: "recording", icon: "waveform", disabled: false, voice: true, busy: false });
  });

  it("语音准备 / 识别中：仍是 recording 态但显示 spinner 并禁用，避免重复触发", () => {
    for (const voice of ["starting", "transcribing"] as const) {
      expect(composerAction({ ...base, voice })).toMatchObject({
        state: "recording",
        icon: "spinner",
        disabled: true,
        voice: true,
        busy: true
      });
    }
  });

  it("语音失败回落空闲：有内容回到发送、空输入回到语音入口，重试入口由行内提示提供", () => {
    expect(composerAction({ ...base, voice: "error" })).toMatchObject({ state: "idle", icon: "send" });
    expect(composerAction({ ...base, voice: "error", hasDraft: false })).toMatchObject({ state: "idle", icon: "mic" });
  });

  it("提交中：idle + spinner 且禁用", () => {
    expect(composerAction({ ...base, submitting: true, canSend: false })).toMatchObject({
      state: "idle",
      icon: "spinner",
      disabled: true,
      busy: true
    });
  });
});
