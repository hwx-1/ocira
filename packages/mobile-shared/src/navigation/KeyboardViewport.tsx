import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Keyboard, Platform, View, useWindowDimensions, type KeyboardEvent, type LayoutChangeEvent,
  type NativeScrollEvent, type NativeSyntheticEvent, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { keyboardOverlap, nearEnd } from "./keyboard-frame";

const ios = Platform.OS === "ios";

/** One inset for the whole thread, including the composer. Modals own their insets separately. */
export function KeyboardViewport({ children, style, bottomInset = false }: {
  children: ReactNode; style: StyleProp<ViewStyle>; bottomInset?: boolean;
}) {
  const { width, height } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  const [padding, setPadding] = useState(0);
  useFocusEffect(useCallback(() => {
    if (!ios) return;
    const overlap = (frame?: KeyboardEvent["endCoordinates"]) =>
      keyboardOverlap(height, width, bottomInset ? bottom : 0, frame);
    setPadding(overlap(Keyboard.metrics() ?? undefined));
    const change = (event: KeyboardEvent) => {
      if (event.duration > 0) Keyboard.scheduleLayoutAnimation(event);
      setPadding(overlap(event.endCoordinates));
    };
    const hide = (event: KeyboardEvent) => {
      if (event.duration > 0) Keyboard.scheduleLayoutAnimation(event);
      setPadding(0);
    };
    const subscriptions = [
      Keyboard.addListener("keyboardWillShow", change),
      Keyboard.addListener("keyboardWillChangeFrame", change),
      Keyboard.addListener("keyboardWillHide", hide),
      Keyboard.addListener("keyboardDidHide", () => setPadding(0))
    ];
    return () => subscriptions.forEach(sub => sub.remove());
  }, [bottom, bottomInset, height, width]));
  return <View style={[style, ios && { paddingBottom: padding }]}>{children}</View>;
}

type List = { scrollToEnd: (options: { animated: boolean }) => void };
type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/** The keyboard and multiline drafts change viewport height without changing content size.
 * Only a user's scroll may detach the tail; layout and streaming can also emit scroll events. */
export function useTailLayout(list: RefObject<List | null>, pinned: RefObject<boolean>, threshold: number,
  setJumpVisible?: (visible: boolean) => void) {
  const dragging = useRef(false);
  const frame = useRef<number | null>(null);
  const cancel = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  };
  useEffect(() => cancel, []);
  const track = ({ nativeEvent: e }: ScrollEvent) => {
    if (ios && !dragging.current) return;
    const next = nearEnd(e.contentSize.height, e.layoutMeasurement.height, e.contentOffset.y, threshold);
    if (pinned.current === next) return;
    pinned.current = next;
    setJumpVisible?.(!next);
  };
  const begin = () => { cancel(); dragging.current = true; };
  const end = (e: ScrollEvent) => { track(e); dragging.current = false; };
  const onLayout = (e: LayoutChangeEvent) => {
    if (!ios || e.nativeEvent.layout.height <= 0 || !pinned.current || dragging.current) return;
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (pinned.current && !dragging.current) list.current?.scrollToEnd({ animated: false });
    });
  };
  return { onLayout, onScroll: track, onScrollBeginDrag: begin, onScrollEndDrag: end,
    onMomentumScrollBegin: begin, onMomentumScrollEnd: end };
}
