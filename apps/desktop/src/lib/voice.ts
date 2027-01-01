/**
 * 语音输入（设置页「语音」/ 输入区麦克风）：
 * - 渲染层用 MediaRecorder 录音（音频不出本机）；
 * - 识别走引擎的 voice.transcribe（密钥只在引擎侧，渲染层拿不到 API Key）；
 * - 识别结果按词典做后处理，再由调用方注入当前输入框。
 *
 * 本文件同时是桌面端唯一的「语音能力层」：
 * 1) 启动前探测：SpeechRecognition / 安全上下文 / getUserMedia / MediaRecorder / 麦克风权限；
 * 2) 错误码 → 可读文案的映射（禁止把平台英文异常原文透传到 UI）；
 * 3) 统一状态机（idle / starting / recording / transcribing / error + 转写文本 + 错误原因）；
 * 4) 重复 start 防护、abort / 超时 / 卸载时的麦克风流与录音实例清理。
 *
 * 降级策略：桌面端（WKWebView）没有可用的 Web Speech 实现，识别统一走
 * 「MediaRecorder 录音 → 引擎 voice.transcribe」这条既有上传 / 转写链路；
 * 该链路不可用（缺 mediaDevices / MediaRecorder / 非安全上下文 / 权限被拒）时
 * 进入 error 状态并给出明确原因，不静默失败。
 */

import { daemonRpc } from "./daemon-rpc";
import { t } from "./i18n";
import { loadPrefs, notifyPrefsChanged, savePrefs, type VoiceRecording } from "./prefs";

// ---------- 类型 ----------

export type VoiceState = "idle" | "starting" | "recording" | "transcribing" | "error";

/** 归一化后的错误码（DOMException 名、SpeechRecognition 错误码、环境能力问题都归到这里） */
export type VoiceErrorCode =
  | "unsupported"
  | "insecure-context"
  | "not-allowed"
  | "service-not-allowed"
  | "no-speech"
  | "audio-capture"
  | "network"
  | "aborted"
  | "language-not-supported"
  | "timeout"
  | "unknown";

/** 麦克风权限（navigator.permissions 查询结果；WebKit 不支持时为 unknown） */
export type VoicePermission = "granted" | "denied" | "prompt" | "unknown";

/** 最终采用的录音 / 识别策略；桌面端只有 MediaRecorder→引擎转写 与 不可用 两种 */
export type VoiceStrategy = "media-recorder" | "unavailable";

export interface VoiceErrorInfo {
  code: VoiceErrorCode;
  /** 是否值得让用户直接重试（权限 / 环境类为 false） */
  retryable: boolean;
  /** 已本地化的可读文案，可直接展示 */
  message: string;
  /** 原始异常（仅诊断用，不作为 UI 文案） */
  detail: string | null;
}

export interface VoiceCapability {
  /** 是否存在 SpeechRecognition / webkitSpeechRecognition */
  speechRecognition: boolean;
  /** 是否安全上下文（麦克风 API 的前置条件） */
  secureContext: boolean;
  /** navigator.mediaDevices.getUserMedia 是否可用 */
  getUserMedia: boolean;
  /** MediaRecorder 构造器是否可用 */
  mediaRecorder: boolean;
  /** 麦克风权限（probeVoiceCapability 会查 navigator.permissions） */
  permission: VoicePermission;
  /** 选用的策略；不可用时为 "unavailable" */
  strategy: VoiceStrategy;
  /** strategy === "unavailable" 时的原因码 */
  reason: VoiceErrorCode | null;
}

export interface VoiceStatus {
  state: VoiceState;
  /** 已本地化的错误原因；仅 error 状态有值 */
  error: string | null;
  /** 错误码；仅 error 状态有值 */
  errorCode: VoiceErrorCode | null;
  /** 该错误是否可重试；仅 error 状态有意义 */
  retryable: boolean;
  /** 最近一次识别文本（已按词典后处理）；无结果为 null */
  text: string | null;
  /** 当前策略 */
  strategy: VoiceStrategy;
}

type VoiceListener = (state: VoiceState, message?: string) => void;
type VoiceStatusListener = (status: VoiceStatus) => void;

// ---------- 模块状态 ----------

let recorder: MediaRecorder | null = null;
let activeStream: MediaStream | null = null;
let chunks: BlobPart[] = [];
let state: VoiceState = "idle";
let lastError: VoiceErrorInfo | null = null;
let lastText: string | null = null;
let lastStrategy: VoiceStrategy = "unavailable";
/** 启动令牌：abort / dispose 时置空，令挂起中的 getUserMedia 结果被丢弃 */
let startToken: symbol | null = null;

const listeners = new Set<VoiceListener>();
const statusListeners = new Set<VoiceStatusListener>();

const STOP_TIMEOUT_MS = 5000;
const TRANSCRIBE_TIMEOUT_MS = 60000;

export function getVoiceStatus(): VoiceStatus {
  return {
    state,
    error: lastError?.message ?? null,
    errorCode: lastError?.code ?? null,
    retryable: Boolean(lastError?.retryable),
    text: lastText,
    strategy: lastStrategy
  };
}

function setState(next: VoiceState, error?: VoiceErrorInfo | null) {
  state = next;
  lastError = next === "error" ? error ?? null : null;
  const message = lastError?.message;
  for (const listener of listeners) listener(next, message);
  const snapshot = getVoiceStatus();
  for (const listener of statusListeners) listener(snapshot);
}

export function getVoiceState(): VoiceState {
  return state;
}

export function subscribeVoice(listener: VoiceListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 状态机快照 + 变化订阅（供输入区消费统一状态：state / error / errorCode / retryable / text） */
export function subscribeVoiceStatus(listener: VoiceStatusListener): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

// ---------- 错误映射 ----------

class VoiceTimeoutError extends Error {
  constructor() {
    super("voice timeout");
    this.name = "VoiceTimeoutError";
  }
}

const CJK = /[\u4e00-\u9fff]/;

/** 可重试性：权限 / 环境 / 语言类不可重试，其余（无语音、设备占用、网络、超时、取消）可重试 */
const RETRYABLE: Record<VoiceErrorCode, boolean> = {
  unsupported: false,
  "insecure-context": false,
  "not-allowed": false,
  "service-not-allowed": false,
  "no-speech": true,
  "audio-capture": true,
  network: true,
  aborted: true,
  "language-not-supported": false,
  timeout: true,
  unknown: true
};

const MESSAGE_KEY: Record<VoiceErrorCode, string> = {
  unsupported: "voice.error.unsupported",
  "insecure-context": "voice.error.insecureContext",
  "not-allowed": "voice.error.notAllowed",
  "service-not-allowed": "voice.error.serviceNotAllowed",
  "no-speech": "voice.error.noSpeech",
  "audio-capture": "voice.error.audioCapture",
  network: "voice.error.network",
  aborted: "voice.error.aborted",
  "language-not-supported": "voice.error.languageNotSupported",
  timeout: "voice.error.timeout",
  unknown: "voice.error.unknown"
};

/** 把任意来源的错误码（DOMException 名 / SpeechRecognition 错误码 / 自家错误码）归一化 */
function normalizeErrorCode(raw: string): VoiceErrorCode | null {
  const key = raw.trim().toLowerCase();
  switch (key) {
    case "notallowederror":
    case "not-allowed":
    case "permission-denied":
    case "permissiondeniederror":
      return "not-allowed";
    case "servicenotallowederror":
    case "service-not-allowed":
      return "service-not-allowed";
    case "nospeech":
    case "no-speech":
    case "speech-timeout":
    case "speechtimeout":
      return "no-speech";
    case "audiocapture":
    case "audio-capture":
    case "notfounderror":
    case "not-found":
    case "devicesnotfounderror":
    case "notreadableerror":
    case "trackstarterror":
      return "audio-capture";
    case "network":
    case "networkerror":
      return "network";
    case "aborted":
    case "aborterror":
      return "aborted";
    case "languagenotsupported":
    case "language-not-supported":
      return "language-not-supported";
    case "timeout":
    case "timeouterror":
    case "voicetimeouterror":
      return "timeout";
    case "insecure-context":
    case "insecurecontext":
      return "insecure-context";
    case "unsupported":
    case "api-unsupported":
      return "unsupported";
    case "securityerror":
      return "not-allowed";
    default:
      return null;
  }
}

/** 平台英文异常原文的兜底识别（Chrome/WKWebView 的 getUserMedia / SpeechRecognition 常见措辞） */
function codeFromMessageText(message: string): VoiceErrorCode | null {
  if (/not allowed by the user agent|denied permission|permission (was )?denied/i.test(message)) return "not-allowed";
  if (/no speech|speech timed? ?out/i.test(message)) return "no-speech";
  if (/language.*not supported|unsupported language/i.test(message)) return "language-not-supported";
  if (/audio capture|no microphone|device.*not found|requested device not found/i.test(message)) return "audio-capture";
  if (/network/i.test(message)) return "network";
  if (/secure context|only supported over https/i.test(message)) return "insecure-context";
  if (/aborted/i.test(message)) return "aborted";
  return null;
}

/**
 * 错误码 → 可读文案。
 * - 已知码：一律返回本地化文案（中文 / 英文随当前语言），绝不返回英文原文；
 * - 未知码：若原始信息本身已是中文（如引擎侧 voice.transcribe 的明确提示）则保留，
 *   否则回落「语音输入失败，请重试」，原始英文只进 detail（诊断用，不展示）。
 */
export function mapVoiceErrorCode(rawCode: string | null | undefined, detail?: string | null): VoiceErrorInfo {
  const detailText = detail?.trim() ? detail.trim() : null;
  const known = rawCode ? normalizeErrorCode(rawCode) : null;
  const code = known ?? (detailText ? codeFromMessageText(detailText) : null) ?? "unknown";
  if (code === "unknown" && detailText && CJK.test(detailText)) {
    return { code, retryable: RETRYABLE[code], message: detailText, detail: detailText };
  }
  return { code, retryable: RETRYABLE[code], message: t(MESSAGE_KEY[code]), detail: detailText };
}

/** 任意异常 → 可读错误信息（Error / DOMException / {code,name,message} / 字符串） */
export function mapVoiceError(err: unknown): VoiceErrorInfo {
  if (typeof err === "string") return mapVoiceErrorCode(err, err);
  if (err && typeof err === "object") {
    const record = err as { name?: unknown; code?: unknown; message?: unknown };
    const name = typeof record.name === "string" ? record.name : null;
    const code = typeof record.code === "string" ? record.code : null;
    const message = typeof record.message === "string" ? record.message : null;
    return mapVoiceErrorCode(name ?? code, message ?? code ?? name);
  }
  return mapVoiceErrorCode(null, err == null ? null : String(err));
}

// ---------- 能力探测 ----------

type SpeechRecognitionCtor = new () => unknown;

interface VoiceEnv {
  speechRecognition: boolean;
  secureContext: boolean;
  getUserMedia: boolean;
  mediaRecorder: boolean;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof globalThis === "undefined") return null;
  const scope = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function readSecureContext(): boolean {
  if (typeof isSecureContext !== "undefined") return isSecureContext;
  if (typeof location === "undefined") return false;
  const { protocol, hostname } = location;
  return (
    protocol === "https:" ||
    protocol === "tauri:" ||
    protocol === "asset:" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1"
  );
}

function readEnv(): VoiceEnv {
  const nav = typeof navigator === "undefined" ? null : navigator;
  return {
    speechRecognition: getSpeechRecognitionCtor() !== null,
    secureContext: readSecureContext(),
    getUserMedia: typeof nav?.mediaDevices?.getUserMedia === "function",
    mediaRecorder: typeof MediaRecorder !== "undefined"
  };
}

/** 纯函数：由环境决定策略与不可用原因（便于单测分支） */
export function resolveVoiceStrategy(env: VoiceEnv): { strategy: VoiceStrategy; reason: VoiceErrorCode | null } {
  if (env.getUserMedia && env.mediaRecorder) return { strategy: "media-recorder", reason: null };
  if (!env.getUserMedia) {
    // 非安全上下文时浏览器会直接隐藏 mediaDevices，优先报「安全上下文」这个真实原因
    if (!env.secureContext && !env.speechRecognition) return { strategy: "unavailable", reason: "insecure-context" };
    return { strategy: "unavailable", reason: "unsupported" };
  }
  // 有 getUserMedia 但没有 MediaRecorder：无法录音上传，识别通道没有输入源
  return { strategy: "unavailable", reason: "unsupported" };
}

/** 启动前探测（不触发系统权限弹窗的版本：permission 为 unknown） */
export function probeVoiceCapabilitySync(): VoiceCapability {
  const env = readEnv();
  const { strategy, reason } = resolveVoiceStrategy(env);
  return { ...env, permission: "unknown", strategy, reason };
}

async function queryMicrophonePermission(): Promise<VoicePermission> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) return "unknown";
  try {
    const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
    if (status?.state === "granted" || status?.state === "denied" || status?.state === "prompt") return status.state;
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** 启动前探测：能力 + 权限，得出可用策略 */
export async function probeVoiceCapability(): Promise<VoiceCapability> {
  const env = readEnv();
  const { strategy, reason } = resolveVoiceStrategy(env);
  const permission = env.getUserMedia ? await queryMicrophonePermission() : "unknown";
  return { ...env, permission, strategy, reason };
}

// ---------- 录音实现 ----------

/** 优先用浏览器原生支持的容器格式（Safari 只有 mp4） */
function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

function releaseStream(stream: MediaStream | null | undefined) {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) track.stop();
  } catch {
    // 流已结束或桩实现缺 getTracks：忽略清理异常
  }
}

/** 清掉当前录音实例与麦克风流（不改状态机） */
function releaseRecorder() {
  const active = recorder;
  recorder = null;
  if (active) {
    active.ondataavailable = null;
    active.onerror = null;
    active.onstop = null;
    try {
      if (active.state !== "inactive") active.stop();
    } catch {
      // 已经停止
    }
    releaseStream(active.stream);
  }
  releaseStream(activeStream);
  activeStream = null;
  chunks = [];
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new VoiceTimeoutError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export async function startRecording(): Promise<void> {
  // 防重复 start / 连点：启动中、录音中、识别中一律忽略
  if (state === "starting" || state === "recording" || state === "transcribing") return;
  const token = Symbol("voice-start");
  startToken = token;
  lastText = null;
  setState("starting");

  const capability = await probeVoiceCapability();
  if (startToken !== token) return; // 已被 abortRecording / disposeVoice 取消
  lastStrategy = capability.strategy;

  if (capability.strategy !== "media-recorder") {
    startToken = null;
    setState("error", mapVoiceErrorCode(capability.reason ?? "unsupported"));
    return;
  }
  if (capability.permission === "denied") {
    // 已经明确被拒：不再触发系统弹窗，直接给出可读原因与开启指引
    startToken = null;
    setState("error", mapVoiceErrorCode("not-allowed"));
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (startToken !== token) {
      // 权限弹窗期间被取消 / 组件卸载：立刻释放麦克风流
      releaseStream(stream);
      return;
    }
    activeStream = stream;
    chunks = [];
    const mimeType = pickMimeType();
    const next = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recorder = next;
    next.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    next.onerror = () => {
      // 录音过程中设备出错（拔掉 / 被占用）：释放麦克风流并给出可读原因
      if (recorder === next) releaseRecorder();
      setState("error", mapVoiceErrorCode("audio-capture"));
    };
    next.start();
    setState("recording");
  } catch (err) {
    if (startToken !== token) return;
    releaseRecorder();
    setState("error", mapVoiceError(err));
  } finally {
    if (startToken === token) startToken = null;
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("录音读取失败"));
    reader.readAsDataURL(blob);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 词典后处理：
 * - 「错词 => 正词」：把识别出的错词替换成正确写法；
 * - 单个词：把大小写不一致的写法规范成词典里的写法（专有名词）。
 */
export function applyDictionary(text: string, dictionary: string[]): string {
  let out = text;
  for (const raw of dictionary) {
    const [from, to] = raw.split("=>").map((part) => part.trim());
    if (!from) continue;
    out = out.replace(new RegExp(escapeRegExp(from), "gi"), to || from);
  }
  return out;
}

function pushRecent(text: string) {
  const prefs = loadPrefs();
  const next: VoiceRecording[] = [{ text, at: Date.now() }, ...prefs.voiceRecent].slice(0, 20);
  savePrefs({ ...prefs, voiceRecent: next });
  notifyPrefsChanged();
}

/** 停止录音并识别；返回处理后的文本（失败 / 空结果返回 null，原因通过订阅抛出） */
export async function stopRecording(): Promise<string | null> {
  const active = recorder;
  if (!active || state !== "recording") return null;
  recorder = null;
  active.onerror = null;
  const stream = active.stream ?? activeStream;
  const blob = await new Promise<Blob>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(new Blob(chunks, { type: active.mimeType || "audio/webm" }));
    };
    // onstop 迟迟不触发时兜底：不卡在录音态，按已采集的数据继续
    const timer = setTimeout(finish, STOP_TIMEOUT_MS);
    active.onstop = finish;
    try {
      if (active.state !== "inactive") active.stop();
      else finish();
    } catch {
      finish();
    }
  });
  active.ondataavailable = null;
  active.onstop = null;
  releaseStream(stream);
  releaseStream(activeStream);
  activeStream = null;
  chunks = [];

  if (blob.size === 0) {
    // 没采到任何音频：回到空闲，不调用识别
    setState("idle");
    return null;
  }

  setState("transcribing");
  try {
    const res = await withTimeout(
      daemonRpc.request<{ text: string }>("voice.transcribe", {
        audioBase64: await blobToBase64(blob),
        mimeType: blob.type
      }),
      TRANSCRIBE_TIMEOUT_MS
    );
    const text = applyDictionary(String(res.text ?? "").trim(), loadPrefs().voiceDictionary);
    lastText = text || null;
    setState("idle");
    if (!text) return null;
    pushRecent(text);
    return text;
  } catch (err) {
    setState("error", mapVoiceError(err));
    return null;
  }
}

/** 取消录音（热键松开取消 / 放弃本次输入）：丢弃音频、释放麦克风流、回到 idle */
export function abortRecording(): void {
  startToken = null;
  releaseRecorder();
  if (state !== "idle") setState("idle");
}

/** 组件卸载时的清理入口：释放麦克风流与录音实例，清掉残留转录文本 */
export function disposeVoice(): void {
  abortRecording();
  lastText = null;
}
