import { useEffect, useMemo, useRef, useState } from "react";
import { Dimensions, Keyboard, Platform, useWindowDimensions } from "react-native";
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
  const { height: windowHeight } = useWindowDimensions();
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
    const screenHeight = Dimensions.get("screen").height;
    const readHeight = (height: number, screenY?: number) => {
      const raw = Math.max(0, Math.round(height));
      if (raw === 0) return 0;
      if (Platform.OS === "ios" && typeof screenY === "number") {
        // 键盘被交互式下滑时 screenY 会移到屏幕外，用重叠高度更准确
        return Math.max(0, Math.round(screenHeight - screenY));
      }
      return raw;
    };

    // 面板打开时键盘可能已经弹起（例如从一个带输入框的抽屉切过来），先按当前键盘状态对齐
    const metrics = Keyboard.metrics();
    if (metrics) setKeyboardHeight(readHeight(metrics.height ?? 0, metrics.screenY));

    if (Platform.OS === "ios") {
      // keyboardWillChangeFrame 覆盖弹出、切换键盘类型与收起
      const sub = Keyboard.addListener("keyboardWillChangeFrame", (event) => {
        setKeyboardHeight(readHeight(event.endCoordinates?.height ?? 0, event.endCoordinates?.screenY));
      });
      return () => sub.remove();
    }

    const onShow = Keyboard.addListener("keyboardDidShow", (event) => {
      setKeyboardHeight(readHeight(event.endCoordinates?.height ?? 0));
    });
    const onHide = Keyboard.addListener("keyboardDidHide", () => setKeyboardHeight(0));
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [enabled]);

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
