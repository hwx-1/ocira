import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import { Keyboard, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { useKeyboardHandler } from "react-native-keyboard-controller";
import Animated, { type DerivedValue, useAnimatedStyle, useDerivedValue, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { coversBottom, keyboardMovement, keyboardPadding } from "./keyboard-inset";
export { useTailLayout } from "@shared/src/navigation/KeyboardViewport";

const Frame = createContext<DerivedValue<number> | null>(null);

// All screens and the tab bar observe the same live keyboard frame.
export function KeyboardFrameProvider({ children }: { children: ReactNode }) {
  const screen = useWindowDimensions();
  const height = useSharedValue(0);
  const docked = useSharedValue(true);
  useLayoutEffect(() => {
    docked.value = coversBottom(screen.width, screen.height, Keyboard.metrics() ?? undefined);
    const listener = Keyboard.addListener("keyboardWillChangeFrame", event => {
      const frame = event.endCoordinates;
      if (frame.screenY < screen.height) docked.value = coversBottom(screen.width, screen.height, frame);
    });
    return () => listener.remove();
  }, [docked, screen.width, screen.height]);
  useKeyboardHandler(keyboardMovement(height), []);
  const visible = useDerivedValue(() => docked.value ? height.value : 0);
  return <Frame.Provider value={visible}>{children}</Frame.Provider>;
}

export function useKeyboardFrame() {
  const frame = useContext(Frame);
  if (!frame) throw new Error("KeyboardFrameProvider is missing");
  return frame;
}

export function KeyboardViewport({ children, style, bottomInset = false }: {
  children: ReactNode; style: StyleProp<ViewStyle>; bottomInset?: boolean;
}) {
  const height = useKeyboardFrame();
  const insets = useSafeAreaInsets();
  const reserved = bottomInset ? insets.bottom : 0;
  const keyboard = useAnimatedStyle(() => ({ paddingBottom: keyboardPadding(height.value, reserved) }));
  return <Animated.View style={[style, { minHeight: 0 }, keyboard]}>{children}</Animated.View>;
}
