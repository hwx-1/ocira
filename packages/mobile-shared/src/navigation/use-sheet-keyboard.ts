import { keyboardOverlap } from "./keyboard-frame";
import { useEffect, useMemo, useRef, useState } from "react";
import { type KeyboardEvent, Keyboard, Platform, useWindowDimensions } from "react-native";
import { resolveSheetKeyboardLayout, type SheetKeyboardLayout } from "./sheet-keyboard";

/**
 * 监听键盘高度，算出底部抽屉（Sheet）需要上移多少。
 * 只应在面板可见时启用（enabled=false 时会退订并把高度归零）。
 */
export function useSheetKeyboardLayout({
  enabled,
  insetsBottom,
  insetsTop
}: {
  enabled: boolean;
  insetsBottom: number;
  insetsTop?: number;
}): SheetKeyboardLayout {
  const { height: windowHeight, width } = useWindowDimensions();
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const baselineRef = useRef(windowHeight);

  useEffect(() => {
    // 记录键盘未弹出时的窗口高度，用来判断 Android 的 Modal 窗口是否已随键盘收缩
    if (keyboardHeight === 0 && windowHeight > baselineRef.current) {
      baselineRef.current = windowHeight;
    }
  }, [keyboardHeight, windowHeight]);

  useEffect(() => {
    if (!enabled) {
      setKeyboardHeight(0);
      return;
    }
    const readHeight = (height: number) => Math.max(0, Math.round(height));
    // 面板打开时键盘可能已经弹起（例如从一个带输入框的抽屉切过来），先按当前键盘状态对齐
    const metrics = Keyboard.metrics();
    if (Platform.OS === "ios") {
      const update = (event: KeyboardEvent, next: number) => {
        if (event.duration > 0) Keyboard.scheduleLayoutAnimation?.(event);
        setKeyboardHeight(next);
      };
      const change = (event: KeyboardEvent) => update(event, keyboardOverlap(windowHeight, width, 0, event.endCoordinates));
      const hide = (event: KeyboardEvent) => update(event, 0);
      setKeyboardHeight(keyboardOverlap(windowHeight, width, 0, metrics ?? undefined));
      const subscriptions = [
        Keyboard.addListener("keyboardWillShow", change),
        Keyboard.addListener("keyboardWillChangeFrame", change),
        Keyboard.addListener("keyboardDidShow", change),
        Keyboard.addListener("keyboardWillHide", hide),
        Keyboard.addListener("keyboardDidHide", hide)
      ];
      return () => subscriptions.forEach(sub => sub.remove());
    }
    if (metrics) setKeyboardHeight(readHeight(metrics.height ?? 0));
    const onShow = Keyboard.addListener("keyboardDidShow", (event) => {
      setKeyboardHeight(readHeight(event.endCoordinates?.height ?? 0));
    });
    const onHide = Keyboard.addListener("keyboardDidHide", () => setKeyboardHeight(0));
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [enabled, width, windowHeight]);

  return useMemo(
    () =>
      resolveSheetKeyboardLayout({
        platform: Platform.OS,
        keyboardHeight,
        windowHeight,
        baselineWindowHeight: baselineRef.current,
        insetsBottom,
        insetsTop
      }),
    [insetsBottom, insetsTop, keyboardHeight, windowHeight]
  );
}
