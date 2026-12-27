import { AppState, Platform } from "react-native";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";
import { showPermissionNotice } from "./permission-notice";

import { joinTranscript } from "./voice-text";

export { joinTranscript };

const isHarmony = (Platform.OS as string) === "harmony";
type SpeechPackage = typeof import("expo-speech-recognition");
declare function require(name: "expo-speech-recognition"): SpeechPackage;
const speech = (() => {
  try { return require("expo-speech-recognition"); } catch { return null; }
})();
const ExpoSpeechRecognitionModule = speech?.ExpoSpeechRecognitionModule;
const useSpeechRecognitionEvent: SpeechPackage["useSpeechRecognitionEvent"] =
  speech?.useSpeechRecognitionEvent ?? (() => undefined);

function localizeVoiceError(code: string, message?: string): string | null {
  switch (code) {
    case "aborted":
      return null;
    case "no-speech":
    case "speech-timeout":
      return "未检测到语音，请靠近麦克风重试";
    case "not-allowed":
    case "service-not-allowed":
      if (isHarmony) return "请在系统设置中允许 Ocira 使用麦克风，并检查中文离线语音包";
      return Platform.OS === "android"
        ? "请在系统设置中允许 Ocira 使用麦克风，并确认已启用语音识别服务"
        : "未获得语音识别权限，请在系统设置中开启「麦克风」与「语音识别」";
    case "network":
      return "语音识别网络连接失败，请稍后重试";
    case "audio-capture":
      return "无法打开麦克风，请检查是否被其他应用占用";
    case "interrupted":
      return "语音输入被系统中断";
    case "language-not-supported":
      return "当前设备暂不支持中文语音识别";
    default:
      return message?.trim() || "语音识别失败，请重试";
  }
}

export interface VoiceInputState {
  listening: boolean;
  elapsedSec: number;
  /** 归一化音量强度 0..1 */
  level: number;
  start: () => Promise<void>;
  stop: () => void;
  cancel: () => void;
  toggle: () => void;
}

export function useVoiceInput(params: {
  value: string;
  onChangeText: (next: string) => void;
  onError?: (message: string) => void;
  lang?: string;
}): VoiceInputState {
  const { value, onChangeText, onError, lang = "zh-CN" } = params;

  const [listening, setListening] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);

  const activeRef = useRef(false);
  const startingRef = useRef<symbol | null>(null);
  const abortedRef = useRef(false);
  const receivedTextRef = useRef(false);
  const baseTextRef = useRef("");
  const committedTextRef = useRef("");
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChangeText);
  const onErrorRef = useRef(onError);

  valueRef.current = value;
  onChangeRef.current = onChangeText;
  onErrorRef.current = onError;

  useEffect(() => {
    if (!listening) {
      setElapsedSec(0);
      setLevel(0);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);
    return () => clearInterval(timer);
  }, [listening]);

  useEffect(() => {
    // On Android the permission request may resolve after the activity has
    // been closed. Never start or continue dictation in the background.
    const subscription = Platform.OS === "android" || isHarmony ? AppState.addEventListener("change", (state) => {
      // Android pauses the activity for the permission dialog too. A pending
      // request checks AppState on resolution; only abort an active recorder.
      if (state !== "background") return;
      if (activeRef.current) {
        activeRef.current = false;
        setListening(false);
        try { ExpoSpeechRecognitionModule?.abort(); } catch { /* Already stopped. */ }
      }
    }) : undefined;
    return () => {
      subscription?.remove();
      startingRef.current = null;
      if (activeRef.current) {
        activeRef.current = false;
        try {
          ExpoSpeechRecognitionModule?.abort();
        } catch {
          // 忽略卸载时的清理异常
        }
      }
    };
  }, []);

  useSpeechRecognitionEvent("start", () => {
    if (!activeRef.current) return;
    setListening(true);
  });

  useSpeechRecognitionEvent("result", (event) => {
    if (!activeRef.current || abortedRef.current) return;
    const transcript = event.results[0]?.transcript ?? "";
    if (!transcript.trim()) return;
    receivedTextRef.current = true;
    const combined = joinTranscript(committedTextRef.current, transcript);
    onChangeRef.current(combined);
    if (event.isFinal) {
      committedTextRef.current = combined;
    }
  });

  useSpeechRecognitionEvent("volumechange", (event) => {
    if (!activeRef.current || abortedRef.current) return;
    const normalized = Math.max(0, Math.min(1, event.value / 10));
    setLevel(normalized);
  });

  useSpeechRecognitionEvent("error", (event) => {
    if (!activeRef.current) return;
    const wasAborted = abortedRef.current;
    const hadText = receivedTextRef.current;
    activeRef.current = false;
    abortedRef.current = false;
    setListening(false);
    if (wasAborted) return;
    if (event.error === "no-speech" && hadText) return;
    const msg = localizeVoiceError(event.error, event.message);
    if (msg) onErrorRef.current?.(msg);
  });

  useSpeechRecognitionEvent("end", () => {
    if (!activeRef.current) return;
    activeRef.current = false;
    abortedRef.current = false;
    setListening(false);
  });

  const start = useCallback(async () => {
    if (activeRef.current || startingRef.current) return;
    const attempt = Symbol();
    startingRef.current = attempt;
    try {
      if (
        !ExpoSpeechRecognitionModule ||
        typeof ExpoSpeechRecognitionModule.requestPermissionsAsync !== "function"
      ) {
        onErrorRef.current?.("当前安装包尚未包含原生语音识别模块，请重新构建客户端");
        return;
      }

      const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (startingRef.current !== attempt || ((Platform.OS === "android" || isHarmony) && AppState.currentState === "background")) return;
      if (!permission.granted) {
        if (!permission.canAskAgain) {
          showPermissionNotice("voice");
        } else {
          onErrorRef.current?.(Platform.OS === "android" || isHarmony
            ? "需要麦克风权限才能使用语音转文字" : "需要麦克风与语音识别权限才能使用语音转文字");
        }
        return;
      }

      if (
        typeof ExpoSpeechRecognitionModule.isRecognitionAvailable === "function" &&
        !ExpoSpeechRecognitionModule.isRecognitionAvailable()
      ) {
        onErrorRef.current?.(Platform.OS === "android"
          ? "未找到语音识别服务，请在系统设置中安装或启用语音输入" : "当前设备暂不支持系统语音识别");
        return;
      }

      baseTextRef.current = valueRef.current;
      committedTextRef.current = valueRef.current;
      receivedTextRef.current = false;
      abortedRef.current = false;
      activeRef.current = true;
      setListening(true);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);

      ExpoSpeechRecognitionModule.start({
        lang,
        interimResults: true,
        // Android 12 and older only support one utterance at a time.
        continuous: Platform.OS !== "android" || Number(Platform.Version) >= 33,
        addsPunctuation: Platform.OS !== "android" || Number(Platform.Version) >= 33,
        iosTaskHint: "dictation",
        volumeChangeEventOptions: {
          enabled: true,
          intervalMillis: 120
        }
      });
    } catch (err) {
      if (startingRef.current !== attempt) return;
      activeRef.current = false;
      setListening(false);
      onErrorRef.current?.(err instanceof Error ? err.message : "启动语音识别失败");
    } finally {
      if (startingRef.current === attempt) startingRef.current = null;
    }
  }, [lang]);

  const stop = useCallback(() => {
    if (!activeRef.current) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    try {
      ExpoSpeechRecognitionModule?.stop();
    } catch {
      activeRef.current = false;
      setListening(false);
    }
  }, []);

  const cancel = useCallback(() => {
    startingRef.current = null;
    if (!activeRef.current) return;
    abortedRef.current = true;
    activeRef.current = false;
    setListening(false);
    onChangeRef.current(baseTextRef.current);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    try {
      ExpoSpeechRecognitionModule?.abort();
    } catch {
      // 忽略取消异常
    }
  }, []);

  const toggle = useCallback(() => {
    if (activeRef.current) {
      stop();
    } else {
      void start();
    }
  }, [start, stop]);

  return {
    listening,
    elapsedSec,
    level,
    start,
    stop,
    cancel,
    toggle
  };
}
