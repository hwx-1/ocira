/**
 * 运行时自检（设置页「语音 / 浏览器」）：把「只能真机验证」的东西变成可读的原因。
 * - 麦克风权限：先查权限状态，再按需做一次真实采集探测；
 * - 全局热键：由 useVoiceInput 在注册成功 / 失败时写入；
 * - 内置浏览器：只有 Tauri 壳内有真实子 webview，浏览器预览模式直接说明原因。
 */

import { t } from "./i18n";

export interface CheckState {
  ok: boolean;
  detail: string;
}

export const isTauriShell = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// ---------- 全局热键注册状态 ----------

let hotkeyState: CheckState = { ok: false, detail: t("selfcheck.hotkey.unregistered") };
const hotkeyListeners = new Set<() => void>();

export function setHotkeyStatus(next: CheckState) {
  hotkeyState = next;
  for (const listener of hotkeyListeners) listener();
}

export function getHotkeyStatus(): CheckState {
  return hotkeyState;
}

export function subscribeHotkeyStatus(listener: () => void): () => void {
  hotkeyListeners.add(listener);
  return () => hotkeyListeners.delete(listener);
}

// ---------- 麦克风 ----------

/** 不触发系统弹窗的权限查询（WebKit 不支持时返回未知） */
export async function checkMicrophonePermission(): Promise<CheckState> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return { ok: false, detail: t("selfcheck.mic.unsupported") };
  }
  try {
    const status = await navigator.permissions?.query({ name: "microphone" as PermissionName });
    if (status?.state === "denied") return { ok: false, detail: t("selfcheck.mic.denied") };
    if (status?.state === "granted") return { ok: true, detail: t("selfcheck.mic.granted") };
    return { ok: true, detail: t("selfcheck.mic.prompt") };
  } catch {
    return { ok: true, detail: t("selfcheck.mic.unknown") };
  }
}

/** 真实采集探测：拿到音频流即视为可用（立刻关闭，不录音） */
export async function testMicrophone(): Promise<CheckState> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return { ok: false, detail: t("selfcheck.mic.unsupported") };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return { ok: true, detail: t("selfcheck.mic.testOk") };
  } catch (err) {
    const name = err instanceof DOMException ? err.name : "";
    if (name === "NotAllowedError") return { ok: false, detail: t("selfcheck.mic.denied") };
    if (name === "NotFoundError") return { ok: false, detail: t("selfcheck.mic.notFound") };
    return { ok: false, detail: t("selfcheck.mic.failed", { message: err instanceof Error ? err.message : String(err) }) };
  }
}

// ---------- 内置浏览器 ----------

export function checkBrowserPane(): CheckState {
  return isTauriShell
    ? { ok: true, detail: t("selfcheck.browser.ok") }
    : { ok: false, detail: t("selfcheck.browser.preview") };
}
