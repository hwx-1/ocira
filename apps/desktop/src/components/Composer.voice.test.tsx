import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskModelOption } from "@myagent/protocol-sdk";
import { setLanguage } from "../lib/i18n";

/** 可控的语音状态机桩：让 Composer 的三态 / 失败提示可以在静态渲染里逐态核对 */
const voiceMock = vi.hoisted(() => ({
  status: {
    state: "idle" as "idle" | "starting" | "recording" | "transcribing" | "error",
    error: null as string | null,
    errorCode: null as string | null,
    retryable: false,
    text: null as string | null,
    strategy: "media-recorder" as const
  },
  startRecording: vi.fn(async () => {}),
  stopRecording: vi.fn(async () => null),
  disposeVoice: vi.fn(),
  subscribeVoiceStatus: vi.fn(() => () => {})
}));

vi.mock("../lib/voice", () => ({
  getVoiceStatus: () => voiceMock.status,
  subscribeVoiceStatus: voiceMock.subscribeVoiceStatus,
  startRecording: voiceMock.startRecording,
  stopRecording: voiceMock.stopRecording,
  disposeVoice: voiceMock.disposeVoice
}));

import { Composer, type ComposerProps } from "./Composer";

const MODEL: TaskModelOption = {
  id: "m1",
  displayName: "Astra 高",
  source: "official",
  actualModelName: "astra-high",
  capabilities: [],
  enabled: true,
  available: true
};

const baseProps = (): ComposerProps => ({
  prediction: null,
  value: "",
  onChange: vi.fn(),
  onSubmit: vi.fn(),
  submitting: false,
  disabled: false,
  placeholder: "帮我看看这次 GitHub 构建能不能通过",
  workspace: "/Users/dev/demo",
  onWorkspaceChange: vi.fn(),
  recentWorkspaces: ["/Users/dev/demo"],
  experts: [],
  expertId: "",
  onExpertChange: vi.fn(),
  models: [],
  taskModels: [MODEL],
  modelId: "m1",
  onModelChange: vi.fn(),
  onManageModels: vi.fn(),
  mode: "new",
  isolation: "local",
  onIsolationChange: vi.fn(),
  sandboxMode: "workspace-write",
  approvalPolicy: "workspace-auto",
  permissionSettingsReady: true,
  permissionSettingsBusy: false,
  onSandboxModeChange: vi.fn(),
  onApprovalPolicyChange: vi.fn(),
  onOpenApprovalSettings: vi.fn()
});

const render = (overrides: Partial<ComposerProps> = {}) =>
  renderToStaticMarkup(<Composer {...baseProps()} {...overrides} />);

const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;

beforeEach(() => {
  voiceMock.status = { state: "idle", error: null, errorCode: null, retryable: false, text: null, strategy: "media-recorder" };
  voiceMock.startRecording.mockClear();
  voiceMock.stopRecording.mockClear();
});

afterEach(() => {
  setLanguage("zh");
});

describe("Composer 三合一操作键与唯一的语音入口", () => {
  it("工具栏分成左右两组：左组是附件 + 执行权限，右组是模型 + 三合一操作键", () => {
    const html = render();
    expect(count(html, /data-side="start"/g)).toBe(1);
    expect(count(html, /data-side="end"/g)).toBe(1);
    const startGroup = html.slice(html.indexOf('data-side="start"'), html.indexOf('data-side="end"'));
    expect(startGroup).toContain("data-execution-permissions");
    expect(startGroup).not.toContain("oc-action-btn");
    const endGroup = html.slice(html.indexOf('data-side="end"'));
    expect(endGroup).toContain("data-picker=\"model\"");
    expect(endGroup).toContain("oc-action-btn");
  });

  it("空输入：唯一的语音入口就是右下角操作键（麦克风），没有第二个麦克风按钮", () => {
    const html = render();
    expect(count(html, /data-voice-entry="true"/g)).toBe(1);
    expect(count(html, /aria-label="语音输入"/g)).toBe(1);
    // 整个输入区只有一个麦克风图标，且就在三合一操作键里
    expect(count(html, /lucide-mic/g)).toBe(1);
    expect(html).toMatch(/class="oc-action-btn"[^>]*>[\s\S]*?lucide-mic/);
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-icon="mic"');
    // 旧布局的两个独立按钮（28px 麦克风 + 30px 发送）已不存在
    expect(html).not.toContain("h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted");
    expect(html).not.toContain("h-[30px] w-[30px]");
  });

  it("有内容空闲：同一个按钮变成 ↑ 发送，语音入口不再重复出现", () => {
    const html = render({ value: "帮我看看这次构建" });
    expect(count(html, /data-voice-entry="true"/g)).toBe(0);
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-icon="send"');
    expect(html).toContain('aria-label="派发任务"');
    expect(html).not.toContain('disabled=""');
  });

  it("任务执行中：按钮切到 streaming（■ 停止生成），语音空闲不抢位", () => {
    const html = render({ mode: "followUp", running: true, onStop: vi.fn(), value: "继续" });
    expect(html).toContain('data-state="streaming"');
    expect(html).toContain('data-icon="stop"');
    expect(html).toContain('aria-label="停止生成"');
    expect(html).not.toContain('data-icon="mic"');
  });

  it("录音中：按钮切到 recording（波形 + aria-pressed），整条工具栏仍只有这一个语音入口", () => {
    voiceMock.status = { ...voiceMock.status, state: "recording" };
    const html = render();
    expect(html).toContain('data-state="recording"');
    expect(html).toContain('data-icon="waveform"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="停止录音"');
    expect(count(html, /data-voice-entry="true"/g)).toBe(1);
    expect(count(html, /aria-label="停止录音"/g)).toBe(1);
    // 录音中不另行渲染独立的麦克风图标（旧布局的第二个语音入口）
    expect(count(html, /lucide-mic/g)).toBe(0);
    expect(count(html, /lucide-audio-lines/g)).toBe(1);
  });

  it("识别中：按钮显示 spinner 并禁用，避免重复触发录音", () => {
    voiceMock.status = { ...voiceMock.status, state: "transcribing" };
    const html = render();
    expect(html).toContain('data-state="recording"');
    expect(html).toContain('data-icon="spinner"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="正在识别…"');
    expect(html).toMatch(/data-icon="spinner"[^>]*disabled|disabled[^>]*data-icon="spinner"/);
  });

  it("识别失败：输入框内原位展示可读提示与重试入口，不开弹窗、不隐藏输入框、不透出英文原文", () => {
    voiceMock.status = {
      ...voiceMock.status,
      state: "error",
      error: "麦克风权限被系统或应用拒绝：请在「系统设置 → 隐私与安全性 → 麦克风」里允许本应用，然后重试",
      errorCode: "not-allowed",
      retryable: true
    };
    const html = render();
    expect(html).toContain("麦克风权限被系统或应用拒绝");
    expect(html).toContain("oc-voice-error");
    expect(html).toContain("oc-voice-retry");
    expect(html).toContain("重试");
    expect(html).not.toContain("not allowed by the user agent");
    expect(html).not.toContain('role="dialog"');
    expect(html).toContain("<textarea");
    // 失败后按钮回落空闲：仍只有这一处语音入口
    expect(count(html, /data-voice-entry="true"/g)).toBe(1);
  });

  it("不可重试的失败（如权限被拒的不可恢复分支）只展示提示，不给重试按钮", () => {
    voiceMock.status = {
      ...voiceMock.status,
      state: "error",
      error: "当前环境不是安全上下文，系统禁止使用麦克风（请使用桌面端）",
      errorCode: "insecure-context",
      retryable: false
    };
    const html = render();
    expect(html).toContain("当前环境不是安全上下文");
    expect(html).not.toContain("oc-voice-retry");
  });

  it("模型选择与执行权限按钮保持可用（本次只合并语音/发送/停止）", () => {
    const html = render({ value: "有内容" });
    expect(html).toContain("data-picker=\"model\"");
    expect(html).toContain("data-execution-permissions");
    expect(html).toContain("astra-high");
  });
});
