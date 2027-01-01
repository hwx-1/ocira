import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rpcRequest, savePrefs, notifyPrefsChanged, loadPrefsMock } = vi.hoisted(() => ({
  rpcRequest: vi.fn(),
  savePrefs: vi.fn(),
  notifyPrefsChanged: vi.fn(),
  loadPrefsMock: vi.fn(() => ({ voiceDictionary: ["modelcontext => MCP"], voiceRecent: [] as Array<{ text: string; at: number }> }))
}));

vi.mock("./daemon-rpc", () => ({ daemonRpc: { request: rpcRequest } }));
vi.mock("./prefs", () => ({ loadPrefs: loadPrefsMock, savePrefs, notifyPrefsChanged }));

import { setLanguage } from "./i18n";
import {
  abortRecording,
  disposeVoice,
  getVoiceStatus,
  mapVoiceError,
  mapVoiceErrorCode,
  probeVoiceCapability,
  resolveVoiceStrategy,
  startRecording,
  stopRecording,
  subscribeVoice,
  subscribeVoiceStatus
} from "./voice";

const PLATFORM_MESSAGE =
  "The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.";

class FakeTrack {
  stop = vi.fn();
}

class FakeStream {
  tracks = [new FakeTrack()];
  getTracks() {
    return this.tracks;
  }
}

/** 最近一次构造的录音实例（onerror 场景需从外部触发） */
let lastRecorder: FakeMediaRecorder | null = null;

class FakeMediaRecorder {
  static isTypeSupported = (_type: string) => true;
  state = "inactive";
  mimeType: string;
  stream: unknown;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** 子类可覆盖：不产出任何音频数据（模拟空录音） */
  produceData = true;
  constructor(stream: unknown, options?: { mimeType?: string }) {
    this.stream = stream;
    this.mimeType = options?.mimeType ?? "";
    lastRecorder = this;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    if (this.produceData) this.ondataavailable?.({ data: new Blob(["audio-bytes"], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

class EmptyMediaRecorder extends FakeMediaRecorder {
  produceData = false;
}

class FakeFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(_blob: Blob) {
    this.result = "data:audio/webm;base64,QUJD";
    this.onload?.();
  }
}

interface EnvOptions {
  getUserMedia?: () => Promise<unknown>;
  mediaDevices?: boolean;
  permissions?: boolean;
  permissionState?: "granted" | "denied" | "prompt";
  permissionQueryThrows?: boolean;
  secureContext?: boolean;
  MediaRecorderCtor?: typeof FakeMediaRecorder | undefined;
  webkitSpeechRecognition?: boolean;
  stream?: FakeStream;
}

function setupEnv(options: EnvOptions = {}) {
  const stream = options.stream ?? new FakeStream();
  const getUserMedia = options.getUserMedia ?? vi.fn(async () => stream);
  const query =
    options.permissionQueryThrows === true
      ? vi.fn(async () => {
          throw new Error("not supported");
        })
      : vi.fn(async () => ({ state: options.permissionState ?? "prompt" }));
  vi.stubGlobal("navigator", {
    mediaDevices: options.mediaDevices === false ? undefined : { getUserMedia },
    permissions: options.permissions === false ? undefined : { query }
  });
  vi.stubGlobal("isSecureContext", options.secureContext ?? true);
  const recorderCtor = "MediaRecorderCtor" in options ? options.MediaRecorderCtor : FakeMediaRecorder;
  if (recorderCtor) vi.stubGlobal("MediaRecorder", recorderCtor);
  if (options.webkitSpeechRecognition) vi.stubGlobal("webkitSpeechRecognition", class {});
  vi.stubGlobal("FileReader", FakeFileReader);
  return { stream, getUserMedia, query };
}

beforeEach(() => {
  setLanguage("zh");
  lastRecorder = null;
  rpcRequest.mockReset();
  savePrefs.mockReset();
  notifyPrefsChanged.mockReset();
  loadPrefsMock.mockClear();
  disposeVoice();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLanguage("zh");
  disposeVoice();
});

// ---------- 错误码映射 ----------

describe("mapVoiceErrorCode", () => {
  it("本轮平台报错（NotAllowedError + 英文原文）→ 不可重试的权限文案，且不透出英文原文", () => {
    const info = mapVoiceErrorCode("NotAllowedError", PLATFORM_MESSAGE);
    expect(info.code).toBe("not-allowed");
    expect(info.retryable).toBe(false);
    expect(info.message).toContain("麦克风权限");
    expect(info.message).toContain("系统设置");
    expect(info.message).not.toContain("user agent");
    expect(info.detail).toBe(PLATFORM_MESSAGE);
  });

  it("只有英文原文（无错误码）时也能按措辞识别成 not-allowed", () => {
    expect(mapVoiceErrorCode(null, PLATFORM_MESSAGE).code).toBe("not-allowed");
    expect(mapVoiceErrorCode(null, "Permission denied").code).toBe("not-allowed");
  });

  it.each([
    ["service-not-allowed", "service-not-allowed", false],
    ["no-speech", "no-speech", true],
    ["speech-timeout", "no-speech", true],
    ["audio-capture", "audio-capture", true],
    ["network", "network", true],
    ["aborted", "aborted", true],
    ["language-not-supported", "language-not-supported", false],
    ["timeout", "timeout", true],
    ["unsupported", "unsupported", false],
    ["insecure-context", "insecure-context", false]
  ])("语音识别错误码 %s → %s（retryable=%s）并给本地化文案", (raw, expectedCode, retryable) => {
    const info = mapVoiceErrorCode(raw);
    expect(info.code).toBe(expectedCode);
    expect(info.retryable).toBe(retryable);
    expect(info.message).not.toBe(raw);
    expect(/[\u4e00-\u9fff]/.test(info.message)).toBe(true);
  });

  it("DOMException 名逐一归一：NotAllowedError / NotFoundError / NotReadableError / AbortError", () => {
    expect(mapVoiceErrorCode("NotAllowedError").code).toBe("not-allowed");
    expect(mapVoiceErrorCode("NotFoundError").code).toBe("audio-capture");
    expect(mapVoiceErrorCode("NotReadableError").code).toBe("audio-capture");
    expect(mapVoiceErrorCode("AbortError").code).toBe("aborted");
  });

  it("mapping 走当前语言：切到英文后给英文文案", () => {
    setLanguage("en");
    const info = mapVoiceErrorCode("not-allowed");
    expect(info.message).toContain("System Settings");
    expect(info.message).toContain("Microphone");
  });

  it("未知错误：英文原文不进 UI，只留 detail；中文提示（引擎侧）原样保留", () => {
    const english = mapVoiceErrorCode(null, "Some unexpected internal failure");
    expect(english.code).toBe("unknown");
    expect(english.message).toBe("语音输入失败，请重试");
    expect(english.detail).toBe("Some unexpected internal failure");

    const chinese = mapVoiceErrorCode(null, "语音识别通道未配置：请在设置页填写 Whisper 路径或选择识别端点");
    expect(chinese.code).toBe("unknown");
    expect(chinese.message).toBe("语音识别通道未配置：请在设置页填写 Whisper 路径或选择识别端点");
  });

  it("mapVoiceError 能吃 Error / DOMException 形状 / 字符串", () => {
    const dom = Object.assign(new Error(PLATFORM_MESSAGE), { name: "NotAllowedError" });
    expect(mapVoiceError(dom).code).toBe("not-allowed");
    expect(mapVoiceError(Object.assign(new Error("x"), { name: "NotFoundError" })).code).toBe("audio-capture");
    expect(mapVoiceError("not-allowed").code).toBe("not-allowed");
    expect(mapVoiceError(null).code).toBe("unknown");
  });
});

// ---------- 能力探测 ----------

describe("resolveVoiceStrategy", () => {
  const base = { speechRecognition: false, secureContext: true, getUserMedia: true, mediaRecorder: true };

  it("getUserMedia + MediaRecorder 齐备 → 走 MediaRecorder 录音（既有上传/转写链路）", () => {
    expect(resolveVoiceStrategy(base)).toEqual({ strategy: "media-recorder", reason: null });
  });

  it("两者都缺且在非安全上下文 → insecure-context", () => {
    expect(resolveVoiceStrategy({ ...base, secureContext: false, getUserMedia: false, mediaRecorder: false })).toEqual({
      strategy: "unavailable",
      reason: "insecure-context"
    });
  });

  it("缺 getUserMedia（安全上下文 / 有 SpeechRecognition）→ unsupported", () => {
    expect(resolveVoiceStrategy({ ...base, getUserMedia: false, mediaRecorder: false })).toEqual({
      strategy: "unavailable",
      reason: "unsupported"
    });
    expect(
      resolveVoiceStrategy({ ...base, secureContext: false, getUserMedia: false, mediaRecorder: false, speechRecognition: true })
    ).toEqual({ strategy: "unavailable", reason: "unsupported" });
  });

  it("有 getUserMedia 但缺 MediaRecorder → unsupported（没有可上传的录音源）", () => {
    expect(resolveVoiceStrategy({ ...base, mediaRecorder: false })).toEqual({
      strategy: "unavailable",
      reason: "unsupported"
    });
  });
});

describe("probeVoiceCapability", () => {
  it("缺 mediaDevices → strategy=unavailable、reason=unsupported", async () => {
    setupEnv({ mediaDevices: false });
    const cap = await probeVoiceCapability();
    expect(cap.getUserMedia).toBe(false);
    expect(cap.strategy).toBe("unavailable");
    expect(cap.reason).toBe("unsupported");
    expect(cap.permission).toBe("unknown");
  });

  it("能力齐备 + 权限查询 → granted / denied / prompt 如实上报", async () => {
    for (const permissionState of ["granted", "denied", "prompt"] as const) {
      setupEnv({ permissionState });
      const cap = await probeVoiceCapability();
      expect(cap.strategy).toBe("media-recorder");
      expect(cap.permission).toBe(permissionState);
      expect(cap.secureContext).toBe(true);
      expect(cap.mediaRecorder).toBe(true);
      expect(cap.speechRecognition).toBe(false);
    }
  });

  it("存在 webkitSpeechRecognition 时如实上报（桌面端仍走 MediaRecorder 转写）", async () => {
    setupEnv({ webkitSpeechRecognition: true });
    const cap = await probeVoiceCapability();
    expect(cap.speechRecognition).toBe(true);
    expect(cap.strategy).toBe("media-recorder");
  });

  it("permissions.query 抛错（WebKit 不支持）→ permission=unknown，不影响可用性", async () => {
    setupEnv({ permissionQueryThrows: true });
    const cap = await probeVoiceCapability();
    expect(cap.permission).toBe("unknown");
    expect(cap.strategy).toBe("media-recorder");
  });
});

// ---------- 启动链路：权限被拒 / 降级 / 防重复 ----------

describe("startRecording", () => {
  it("权限已明确被拒 → 直接给可读原因，不再弹系统权限、不调用 getUserMedia", async () => {
    const { getUserMedia } = setupEnv({ permissionState: "denied" });
    await startRecording();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.errorCode).toBe("not-allowed");
    expect(status.retryable).toBe(false);
    expect(status.error).toContain("系统设置");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("getUserMedia 抛平台英文原文 → 状态机给本地化文案，原文只进 detail", async () => {
    const err = Object.assign(new Error(PLATFORM_MESSAGE), { name: "NotAllowedError" });
    setupEnv({ getUserMedia: vi.fn(async () => { throw err; }) });
    const seen: Array<string | undefined> = [];
    const off = subscribeVoice((_state, message) => seen.push(message));
    const states: string[] = [];
    const offStatus = subscribeVoiceStatus((status) => states.push(status.state));
    await startRecording();
    off();
    offStatus();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.error).toContain("麦克风权限");
    expect(status.error).not.toContain("user agent");
    expect(status.errorCode).toBe("not-allowed");
    expect(states).toContain("starting");
    expect(seen.at(-1)).toBe(status.error);
  });

  it("能力不可用（缺 MediaRecorder）→ unavailable 原因码明确，不静默失败", async () => {
    setupEnv({ MediaRecorderCtor: undefined });
    await startRecording();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.errorCode).toBe("unsupported");
    expect(status.strategy).toBe("unavailable");
  });

  it("重复 start / 连点：并发第二次调用被忽略，getUserMedia 只调用一次", async () => {
    let resolveStream: ((value: FakeStream) => void) | null = null;
    const stream = new FakeStream();
    const getUserMedia = vi.fn(
      () =>
        new Promise<FakeStream>((resolve) => {
          resolveStream = resolve;
        })
    );
    setupEnv({ getUserMedia });
    const first = startRecording();
    const second = startRecording();
    const third = startRecording();
    await second;
    await third;
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(getumCount(getUserMedia)).toBe(1);
    expect(getVoiceStatus().state).toBe("starting");
    resolveStream!(stream);
    await first;
    expect(getVoiceStatus().state).toBe("recording");
    // 录音中再次 start 也被忽略
    await startRecording();
    expect(getumCount(getUserMedia)).toBe(1);
    expect(getVoiceStatus().state).toBe("recording");
  });

  it("启动阶段被取消（abort / 卸载）→ 拿到的麦克风流立刻释放，状态回到 idle", async () => {
    let resolveStream: ((value: FakeStream) => void) | null = null;
    const stream = new FakeStream();
    const getUserMedia = vi.fn(
      () =>
        new Promise<FakeStream>((resolve) => {
          resolveStream = resolve;
        })
    );
    setupEnv({ getUserMedia });
    const pending = startRecording();
    await vi.waitFor(() => expect(resolveStream).not.toBeNull());
    abortRecording();
    resolveStream!(stream);
    await pending;
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    expect(getVoiceStatus().state).toBe("idle");
  });

  it("录音中设备出错（onerror）→ 释放麦克风流并提示 audio-capture", async () => {
    const { stream } = setupEnv();
    await startRecording();
    expect(getVoiceStatus().state).toBe("recording");
    const active = lastRecorder;
    expect(active).not.toBeNull();
    active!.onerror?.();
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.errorCode).toBe("audio-capture");
  });
});

/** 取 mock 调用次数 */
function getumCount(mock: unknown): number {
  return (mock as ReturnType<typeof vi.fn>).mock.calls.length;
}

// ---------- 停止 / 转写 状态机 ----------

describe("stopRecording", () => {
  it("空闲态调用返回 null，不发生任何副作用", async () => {
    setupEnv();
    await expect(stopRecording()).resolves.toBeNull();
    expect(rpcRequest).not.toHaveBeenCalled();
  });

  it("完整流程：录音 → 录音流释放 → voice.transcribe → 词典后处理 → idle + 转写文本", async () => {
    const { stream } = setupEnv();
    rpcRequest.mockResolvedValue({ text: "用 modelcontext 跑任务" });
    const states: string[] = [];
    const off = subscribeVoiceStatus((status) => states.push(status.state));
    await startRecording();
    const text = await stopRecording();
    off();
    expect(text).toBe("用 MCP 跑任务");
    expect(states).toEqual(["starting", "recording", "transcribing", "idle"]);
    const [method, params] = rpcRequest.mock.calls[0];
    expect(method).toBe("voice.transcribe");
    expect(params).toMatchObject({
      audioBase64: "data:audio/webm;base64,QUJD",
      mimeType: "audio/webm;codecs=opus"
    });
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    const status = getVoiceStatus();
    expect(status.state).toBe("idle");
    expect(status.text).toBe("用 MCP 跑任务");
    expect(savePrefs).toHaveBeenCalledTimes(1);
  });

  it("空录音（没采到音频）→ 回到 idle，不调用识别", async () => {
    setupEnv({ MediaRecorderCtor: EmptyMediaRecorder });
    await startRecording();
    await expect(stopRecording()).resolves.toBeNull();
    expect(rpcRequest).not.toHaveBeenCalled();
    expect(getVoiceStatus().state).toBe("idle");
  });

  it("识别失败（引擎中文提示）→ error 状态保留可读说明", async () => {
    setupEnv();
    rpcRequest.mockRejectedValue(new Error("语音识别通道未配置：请在设置页填写 Whisper 路径或选择识别端点"));
    await startRecording();
    await expect(stopRecording()).resolves.toBeNull();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.error).toBe("语音识别通道未配置：请在设置页填写 Whisper 路径或选择识别端点");
    expect(status.errorCode).toBe("unknown");
    expect(status.retryable).toBe(true);
  });

  it("识别失败（英文异常）→ 不透出原文", async () => {
    setupEnv();
    rpcRequest.mockRejectedValue(new Error("fetch failed: socket hang up"));
    await startRecording();
    await expect(stopRecording()).resolves.toBeNull();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.error).toBe("语音输入失败，请重试");
    expect(status.error).not.toContain("fetch failed");
  });

  it("识别超时（60s）→ error + timeout 码，不永久卡在 transcribing", async () => {
    setupEnv();
    rpcRequest.mockReturnValue(new Promise(() => undefined));
    await startRecording();
    vi.useFakeTimers();
    const pending = stopRecording();
    await vi.advanceTimersByTimeAsync(60000);
    await expect(pending).resolves.toBeNull();
    const status = getVoiceStatus();
    expect(status.state).toBe("error");
    expect(status.errorCode).toBe("timeout");
    expect(status.retryable).toBe(true);
  });
});

// ---------- 清理 ----------

describe("abortRecording / disposeVoice", () => {
  it("取消录音：丢弃音频、释放麦克风流、不触发识别", async () => {
    const { stream } = setupEnv();
    await startRecording();
    abortRecording();
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    expect(getVoiceStatus().state).toBe("idle");
    expect(rpcRequest).not.toHaveBeenCalled();
    await expect(stopRecording()).resolves.toBeNull();
  });

  it("disposeVoice（组件卸载）：释放麦克风流并清掉残留文本", async () => {
    const { stream } = setupEnv();
    rpcRequest.mockResolvedValue({ text: "hello" });
    await startRecording();
    await stopRecording();
    expect(getVoiceStatus().text).toBe("hello");
    await startRecording();
    disposeVoice();
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    const status = getVoiceStatus();
    expect(status.state).toBe("idle");
    expect(status.text).toBeNull();
    expect(status.error).toBeNull();
  });
});
