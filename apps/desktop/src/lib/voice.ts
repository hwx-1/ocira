/**
 * 语音输入（设置页「语音」）：
 * - 渲染层用 MediaRecorder 录音（音频不出本机）；
 * - 识别走引擎的 voice.transcribe（密钥只在引擎侧，渲染层拿不到 API Key）；
 * - 识别结果按词典做后处理，再由调用方注入当前输入框。
 */

import { daemonRpc } from "./daemon-rpc";
import { loadPrefs, notifyPrefsChanged, savePrefs, type VoiceRecording } from "./prefs";

export type VoiceState = "idle" | "recording" | "transcribing" | "error";
type VoiceListener = (state: VoiceState, message?: string) => void;

let recorder: MediaRecorder | null = null;
let chunks: BlobPart[] = [];
let state: VoiceState = "idle";
const listeners = new Set<VoiceListener>();

function setState(next: VoiceState, message?: string) {
  state = next;
  for (const listener of listeners) listener(next, message);
}

export function getVoiceState(): VoiceState {
  return state;
}

export function subscribeVoice(listener: VoiceListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 优先用浏览器原生支持的容器格式（Safari 只有 mp4） */
function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

export async function startRecording(): Promise<void> {
  if (state === "recording") return;
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    setState("error", "当前环境不支持麦克风录音");
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = pickMimeType();
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.start();
    setState("recording");
  } catch (err) {
    setState("error", err instanceof Error ? err.message : String(err));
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

/** 停止录音并识别；返回处理后的文本（失败 / 空结果返回 null，错误信息通过订阅抛出） */
export async function stopRecording(): Promise<string | null> {
  const active = recorder;
  if (!active) return null;
  recorder = null;
  const blob = await new Promise<Blob>((resolve) => {
    active.onstop = () => resolve(new Blob(chunks, { type: active.mimeType || "audio/webm" }));
    active.stop();
  });
  for (const track of active.stream.getTracks()) track.stop();

  setState("transcribing");
  try {
    const res = await daemonRpc.request<{ text: string }>("voice.transcribe", {
      audioBase64: await blobToBase64(blob),
      mimeType: blob.type
    });
    const text = applyDictionary(String(res.text ?? "").trim(), loadPrefs().voiceDictionary);
    setState("idle");
    if (!text) return null;
    pushRecent(text);
    return text;
  } catch (err) {
    setState("error", err instanceof Error ? err.message : String(err));
    return null;
  }
}
