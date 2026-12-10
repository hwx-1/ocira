import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { loadPrefs } from "../lib/prefs";
import { isTauriShell, setHotkeyStatus } from "../lib/selfcheck";
import { eventToKeys, matchesBinding } from "../lib/shortcuts";
import { startRecording, stopRecording } from "../lib/voice";

/**
 * 语音输入热键：
 * - Tauri 壳内注册全局热键（应用未聚焦也能录音）；
 * - 浏览器预览 / 注册失败时退回窗口内按键监听。
 * 识别结果通过 myagent:voice-text 事件广播，由当前输入框消费。
 */

const isTauri = isTauriShell;

/** 绑定写法（Mod+Alt+V）→ Tauri 加速键写法（CommandOrControl+Alt+V） */
export function toAccelerator(keys: string): string {
  return keys
    .split("+")
    .map((part) => {
      if (part === "Mod") return "CommandOrControl";
      if (part === "Control") return "Control";
      if (part === "Alt" || part === "Shift") return part;
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join("+");
}

export function useVoiceInput(enabled = true) {
  const [version, setVersion] = useState(0);
  const holdingRef = useRef(false);

  // 热键 / 触发方式在设置页改动后重新注册
  useEffect(() => {
    const onPrefs = () => setVersion((v) => v + 1);
    window.addEventListener("myagent:prefs-changed", onPrefs);
    return () => window.removeEventListener("myagent:prefs-changed", onPrefs);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const { voiceHotkey: keys, voiceMode: mode } = loadPrefs();
    if (!keys) return;

    const emit = (text: string | null) => {
      if (text) window.dispatchEvent(new CustomEvent("myagent:voice-text", { detail: { text } }));
    };
    const begin = () => {
      if (holdingRef.current) return;
      holdingRef.current = true;
      void startRecording();
    };
    const end = async () => {
      if (!holdingRef.current) return;
      holdingRef.current = false;
      emit(await stopRecording());
    };
    const onPressed = () => {
      if (mode === "hold") begin();
      else if (holdingRef.current) void end();
      else begin();
    };

    let cancelled = false;
    const cleanups: Array<() => void> = [];

    const attachWindowListeners = () => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.repeat || !matchesBinding(e, keys)) return;
        e.preventDefault();
        onPressed();
      };
      const onKeyUp = (e: KeyboardEvent) => {
        if (mode !== "hold" || !matchesBinding(e, keys)) return;
        void end();
      };
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
      cleanups.push(() => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
      });
    };

    if (isTauri) {
      void (async () => {
        try {
          const { register, unregister } = await import("@tauri-apps/plugin-global-shortcut");
          const accelerator = toAccelerator(keys);
          await register(accelerator, (event) => {
            if (event.state === "Pressed") onPressed();
            else if (mode === "hold") void end();
          });
          if (cancelled) await unregister(accelerator).catch(() => undefined);
          else {
            cleanups.push(() => void unregister(accelerator).catch(() => undefined));
            setHotkeyStatus({ ok: true, detail: t("selfcheck.hotkey.registered", { accelerator }) });
          }
        } catch (err) {
          // 插件不可用时退回窗口内监听
          if (!cancelled) {
            attachWindowListeners();
            setHotkeyStatus({
              ok: false,
              detail: t("selfcheck.hotkey.failed", { message: err instanceof Error ? err.message : String(err) })
            });
          }
        }
      })();
    } else {
      attachWindowListeners();
      setHotkeyStatus({ ok: false, detail: t("selfcheck.hotkey.preview") });
    }

    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [enabled, version]);
}
