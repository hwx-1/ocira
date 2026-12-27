import { useCallback, useRef } from "react";
import { Keyboard, Platform } from "react-native";
import { useFocusEffect } from "expo-router";

/** iOS presents a Modal above the stack. Push the next screen only once UIKit
 * has released that presentation, and never after the source lost focus. */
export function useSheetExit(close: () => void) {
  const pending = useRef<(() => void) | undefined>(undefined);
  useFocusEffect(useCallback(() => () => { pending.current = undefined; }, []));
  const onDismiss = () => {
    const resume = pending.current;
    pending.current = undefined;
    resume?.();
  };
  const leave = (next: () => void) => {
    if (pending.current) return;
    if (Platform.OS === "ios") {
      pending.current = next;
      Keyboard.dismiss();
    }
    close();
    if (Platform.OS !== "ios") next();
  };
  return { leave, onDismiss };
}
