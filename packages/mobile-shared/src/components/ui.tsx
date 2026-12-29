import * as Haptics from "expo-haptics";
import { useLayoutEffect, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Modal,
  Platform,
  Switch,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableProps,
  type StyleProp,
  type TextInputProps,
  type ViewStyle
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ChevronLeft,
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  X
} from "lucide-react-native";
import { SpotArt, type Spot } from "./SpotArt";
import type { Tone } from "../lib/format";
import { useSheetKeyboardLayout } from "../navigation/use-sheet-keyboard";
import { useTheme } from "../theme/ThemeProvider";
import { motion, pressScale, radius, spacing, typeScale } from "../theme/tokens";

const ios = Platform.OS === "ios";

export type IconComponent = ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

export function toneColors(theme: ReturnType<typeof useTheme>["theme"], tone: Tone): { fg: string; bg: string } {
  switch (tone) {
    case "green":
      return { fg: theme.green, bg: theme.greenBg };
    case "red":
      return { fg: theme.red, bg: theme.redBg };
    case "amber":
      return { fg: theme.amber, bg: theme.amberBg };
    case "blue":
      return { fg: theme.blue, bg: theme.blueBg };
    default:
      return { fg: theme.textSecondary, bg: theme.accentSoft };
  }
}

const TONE_ICON: Record<Tone, IconComponent> = {
  neutral: Info,
  green: CircleCheck,
  red: CircleAlert,
  amber: TriangleAlert,
  blue: Info
};

// Shared preference store: long lists must not attach a native listener per row.
let reduceMotion: boolean | null = null;
let motionSubscription: { remove: () => void } | undefined;
let motionGeneration = 0;
const motionListeners = new Set<() => void>();
function publishMotion(value: boolean) {
  if (reduceMotion === value) return;
  reduceMotion = value;
  for (const notify of motionListeners) notify();
}
function subscribeMotion(notify: () => void) {
  motionListeners.add(notify);
  if (!motionSubscription) {
    const generation = ++motionGeneration;
    let receivedChange = false;
    motionSubscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      receivedChange = true;
      publishMotion(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (!receivedChange && generation === motionGeneration) publishMotion(value);
    }).catch(() => {
      if (!receivedChange && generation === motionGeneration) publishMotion(true);
    });
  }
  return () => {
    motionListeners.delete(notify);
    if (motionListeners.size === 0) {
      ++motionGeneration;
      motionSubscription?.remove();
      motionSubscription = undefined;
      reduceMotion = null;
    }
  };
}
/** null means the first native preference read has not finished yet. */
export function useMotionPreference() {
  return useSyncExternalStore(subscribeMotion, () => reduceMotion, () => null);
}
export function useReducedMotion() {
  return useMotionPreference() ?? true;
}

export function Toggle({ value, onValueChange, disabled = false, accessibilityLabel }: {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel: string;
}) {
  const { theme } = useTheme();
  if (ios) return (
    <View style={{ minHeight: 44, justifyContent: "center" }}>
      <Switch disabled={disabled} accessibilityLabel={accessibilityLabel} value={value}
        thumbColor={value ? theme.accentContrast : "#FFFFFF"}
        trackColor={{ true: theme.accent, false: theme.borderStrong }} ios_backgroundColor={theme.borderStrong}
        onValueChange={onValueChange} />
    </View>
  );
  return <AnimatedToggle value={value} disabled={disabled} onValueChange={onValueChange} accessibilityLabel={accessibilityLabel} />;
}

function AnimatedToggle({ value, disabled, onValueChange, accessibilityLabel }: Parameters<typeof Toggle>[0]) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const [position] = useState(() => new Animated.Value(value ? 18 : 0));
  useEffect(() => {
    const toValue = value ? 18 : 0;
    if (reduced) { position.setValue(toValue); return; }
    const toggle = Animated.spring(position, { toValue, speed: 31, bounciness: 3, useNativeDriver: true });
    toggle.start();
    return () => toggle.stop();
  }, [position, reduced, value]);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => { void Haptics.selectionAsync().catch(() => undefined); onValueChange(!value); }}
      style={{ minWidth: 48, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.5 : 1 }}
    >
      <View style={{ width: 46, height: 28, borderRadius: 14, justifyContent: "center", paddingHorizontal: 3,
        backgroundColor: value ? theme.accent : theme.borderStrong }}>
        <Animated.View style={{ width: 22, height: 22, borderRadius: 11, transform: [{ translateX: position }], backgroundColor: value ? theme.accentContrast : theme.bg }} />
      </View>
    </Pressable>
  );
}

/* ------------------------------------------------------------------ 动效基础 */

/** 按下时整体缩放的按压容器：所有可点区域统一用它，保证触感反馈一致 */
export function PressableScale({
  children,
  onPress,
  style,
  containerStyle,
  disabled,
  accessibilityState,
  scaleTo = pressScale.normal,
  haptic,
  ...rest
}: Omit<PressableProps, "style" | "children" | "onPress"> & {
  onPress?: () => void;
  children: ReactNode | ((pressed: boolean) => ReactNode);
  style?: StyleProp<ViewStyle> | ((pressed: boolean) => StyleProp<ViewStyle>);
  /** 外层布局样式：flex / alignSelf 这类影响父布局的属性要挂在外层 */
  containerStyle?: StyleProp<ViewStyle>;
  scaleTo?: number;
  haptic?: Haptics.ImpactFeedbackStyle;
}) {
  const scale = useRef(new Animated.Value(1)).current;
  const [pressed, setPressed] = useState(false);
  const reduced = useReducedMotion();

  // 卸载时停掉还在跑的弹簧，避免原生动画节点继续向 JS 推送（会刷警告）
  useEffect(() => () => scale.stopAnimation(), [scale]);

  const spring = (toValue: number) =>
    Animated.spring(scale, { toValue, useNativeDriver: true, speed: 50, bounciness: 0 }).start();

  const resolvedStyle = typeof style === "function" ? style(pressed) : style;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ ...accessibilityState, disabled: disabled ?? accessibilityState?.disabled }}
      disabled={disabled}
      style={containerStyle}
      onPressIn={() => {
        setPressed(true);
        if (!reduced) spring(scaleTo);
      }}
      onPressOut={() => {
        setPressed(false);
        if (!reduced) spring(1);
      }}
      onPress={() => {
        if (haptic !== undefined) void Haptics.impactAsync(haptic).catch(() => undefined);
        onPress?.();
      }}
      {...rest}
    >
      <Animated.View style={[resolvedStyle, { transform: [{ scale: reduced ? 1 : scale }] }]}>
        {typeof children === "function" ? children(pressed) : children}
      </Animated.View>
    </Pressable>
  );
}

/** 入场：淡入 + 上浮，可传延迟做错峰 */
export function Appear({
  children,
  delay = 0,
  offset = 12,
  sideways = false,
  style
}: {
  children: ReactNode;
  delay?: number;
  offset?: number;
  sideways?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) { progress.setValue(1); return; }
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: motion.slow,
      delay,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true
    });
    animation.start();
    return () => animation.stop();
  }, [delay, progress, reduced]);

  const distance = reduced ? 0 : progress.interpolate({ inputRange: [0, 1], outputRange: [offset, 0] });
  return (
    <Animated.View
      style={[
        style,
        {
          opacity: reduced ? 1 : progress,
          transform: sideways ? [{ translateX: distance }] : [{ translateY: distance }]
        }
      ]}
    >
      {children}
    </Animated.View>
  );
}

/** 状态圆点：pulse 时带一圈向外扩散的呼吸光环（在线 / 执行中等活跃态） */
export function StatusDot({ color, pulse = false, size = 8 }: { color: string; pulse?: boolean; size?: number }) {
  const value = useRef(new Animated.Value(0)).current;
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!pulse || reduced) return;
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 1600, easing: Easing.out(Easing.quad), useNativeDriver: true })
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reduced, value]);

  return (
    <View style={{ width: size, height: size }}>
      {pulse && !reduced ? (
        <Animated.View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            borderRadius: size / 2,
            backgroundColor: color,
            opacity: value.interpolate({ inputRange: [0, 1], outputRange: [0.5, 0] }),
            transform: [{ scale: value.interpolate({ inputRange: [0, 1], outputRange: [1, 2.6] }) }]
          }}
        />
      ) : null}
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
    </View>
  );
}

/** 等待态三点动画（模型生成中 / 加载中） */
export function TypingDots({ color }: { color: string }) {
  const values = useRef([0, 1, 2].map(() => new Animated.Value(0))).current;
  const reduced = useReducedMotion();
  useEffect(() => {
    if (reduced) return;
    const animations = values.map((value, index) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(index * 140),
          Animated.timing(value, { toValue: 1, duration: 260, easing: Easing.out(Easing.quad), useNativeDriver: true }),
          Animated.timing(value, { toValue: 0, duration: 260, easing: Easing.in(Easing.quad), useNativeDriver: true }),
          Animated.delay(280)
        ])
      )
    );
    animations.forEach((animation) => animation.start());
    return () => animations.forEach((animation) => animation.stop());
  }, [reduced, values]);

  return (
    <View style={styles.typingDots}>
      {values.map((value, index) => (
        <Animated.View
          key={index}
          style={[
            styles.typingDot,
            {
              backgroundColor: color,
              opacity: reduced ? 0.65 : value.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }),
              transform: [{ translateY: reduced ? 0 : value.interpolate({ inputRange: [0, 1], outputRange: [0, -3] }) }]
            }
          ]}
        />
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------ 布局 */

export function Screen({ children, style, bottomInset = false }: { children: ReactNode; style?: StyleProp<ViewStyle>; bottomInset?: boolean }) {
  const { theme } = useTheme();
  return (
    <SafeAreaView edges={bottomInset ? ["top", "left", "right", "bottom"] : ["top", "left", "right"]} style={[styles.screen, { backgroundColor: theme.bg }, style]}>
      {children}
    </SafeAreaView>
  );
}

/* ------------------------------------------------------------------ 控件 */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "success";

export function Button({
  label,
  onPress,
  variant = "primary",
  size = "md",
  disabled,
  loading,
  icon: Icon,
  style,
  accessibilityLabel
}: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  loading?: boolean;
  icon?: IconComponent;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}) {
  const { theme } = useTheme();

  const palette = (() => {
    switch (variant) {
      case "primary":
        return { bg: theme.accent, fg: theme.accentContrast, border: theme.accent };
      case "secondary":
        return { bg: theme.accentSoft, fg: theme.accent, border: theme.accentSoft };
      case "danger":
        return { bg: theme.redBg, fg: theme.red, border: theme.redBg };
      case "success":
        return { bg: theme.green, fg: theme.mode === "dark" ? theme.bg : "#ffffff", border: theme.green };
      default:
        return { bg: "transparent", fg: theme.textSecondary, border: "transparent" };
    }
  })();

  const minHeight = size === "lg" ? 54 : size === "sm" ? 44 : 48;
  const iconSize = size === "sm" ? 16 : size === "lg" ? 21 : 18;
  const inactive = disabled || loading;

  return (
    <PressableScale
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ busy: Boolean(loading) }}
      disabled={inactive}
      onPress={onPress}
      containerStyle={style}
      scaleTo={pressScale.strong}
      haptic={variant === "primary" || variant === "success" ? Haptics.ImpactFeedbackStyle.Light : undefined}
      style={[
        styles.button,
        {
          borderRadius: ios || size === "lg" ? radius.pill : 16,
          minHeight,
          paddingVertical: spacing.s,
          paddingHorizontal: size === "sm" ? spacing.m : spacing.l,
          backgroundColor: palette.bg,
          borderColor: palette.border,
          opacity: disabled ? 0.4 : 1
        },
        style
      ]}
    >
      {loading ? <ActivityIndicator size="small" color={palette.fg} /> : null}
      {!loading && Icon ? <Icon size={iconSize} color={palette.fg} strokeWidth={2} /> : null}
      <Text style={[styles.buttonLabel, { color: palette.fg, fontSize: size === "sm" ? 13 : size === "lg" ? 16 : 15 }]}>
        {label}
      </Text>
    </PressableScale>
  );
}

export function IconButton({
  icon: Icon,
  onPress,
  label,
  size = 18,
  tone,
  disabled,
  variant = "bare"
}: {
  icon: IconComponent;
  onPress: () => void;
  label: string;
  size?: number;
  tone?: Tone;
  disabled?: boolean;
  variant?: "bare" | "soft" | "solid";
}) {
  const { theme } = useTheme();
  const color = tone ? toneColors(theme, tone).fg : variant === "solid" ? theme.accentContrast : theme.textSecondary;
  const background =
    variant === "soft" ? (tone ? toneColors(theme, tone).bg : theme.accentSoft) : variant === "solid" ? theme.accent : "transparent";

  return (
    <PressableScale
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={8}
      scaleTo={pressScale.strong}
      style={[styles.iconButton, { backgroundColor: background, opacity: disabled ? 0.4 : 1 }]}
    >
      <Icon size={size} color={color} strokeWidth={2} />
    </PressableScale>
  );
}

export function Field({
  label,
  hint,
  error,
  icon: Icon,
  ...props
}: TextInputProps & { label?: string; hint?: string; error?: string | null; icon?: IconComponent }) {
  const { theme } = useTheme();
  const [focused, setFocused] = useState(false);
  const input = (
    <TextInput
      placeholderTextColor={theme.textSecondary}
      selectionColor={ios ? theme.accent : undefined}
      underlineColorAndroid="transparent"
      accessibilityLabel={label}
      {...props}
      onFocus={(event) => {
        setFocused(true);
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        props.onBlur?.(event);
      }}
      style={[
        styles.fieldInput,
        {
          color: theme.text,
          backgroundColor: focused ? theme.bg : theme.bgSubtle,
          borderColor: error ? theme.red : focused ? theme.accent : theme.border,
          borderWidth: 1
        },
        Icon ? styles.fieldInputWithIcon : null,
        props.multiline ? styles.fieldInputMultiline : null,
        props.style
      ]}
    />
  );
  return (
    <View style={styles.field}>
      {label ? <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>{label}</Text> : null}
      {Icon ? (
        <View style={styles.fieldIconWrap}>
          {input}
          <View style={styles.fieldIcon} pointerEvents="none">
            <Icon size={17} color={focused ? theme.accent : theme.textTertiary} strokeWidth={2} />
          </View>
        </View>
      ) : (
        input
      )}
      {error ? <Text accessibilityRole="alert" style={[styles.fieldHint, { color: theme.red }]}>{error}</Text> : null}
      {!error && hint ? <Text style={[styles.fieldHint, { color: theme.textTertiary }]}>{hint}</Text> : null}
    </View>
  );
}

export function Pill({ label, tone = "neutral", dot = false }: { label: string; tone?: Tone; dot?: boolean }) {
  const { theme } = useTheme();
  const colors = toneColors(theme, tone);
  return (
    <View style={[styles.pill, { backgroundColor: colors.bg }]}>
      {dot ? <StatusDot color={colors.fg} size={6} /> : null}
      <Text style={[styles.pillLabel, { color: colors.fg }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

export function Banner({
  text,
  tone = "red",
  onDismiss,
  icon
}: {
  text: string;
  tone?: Tone;
  onDismiss?: () => void;
  icon?: IconComponent;
}) {
  const { theme } = useTheme();
  const colors = toneColors(theme, tone);
  const Icon = icon ?? TONE_ICON[tone];
  return (
    <Appear offset={-6} style={[styles.banner, { backgroundColor: colors.bg, borderColor: colors.bg }]}>
      <Icon size={16} color={colors.fg} strokeWidth={2} />
      <Text accessibilityRole={tone === "red" ? "alert" : undefined} accessibilityLiveRegion={tone === "red" ? "polite" : undefined} style={[styles.bannerText, { color: colors.fg }]}>{text}</Text>
      {onDismiss ? (
        <PressableScale accessibilityLabel="关闭提示" onPress={onDismiss} hitSlop={10} scaleTo={pressScale.strong}>
          <X size={15} color={colors.fg} strokeWidth={2.2} />
        </PressableScale>
      ) : null}
    </Appear>
  );
}

export function EmptyState({
  icon: Icon,
  artwork,
  title,
  subtitle,
  actionLabel,
  onAction
}: {
  icon: IconComponent;
  artwork?: ReactNode;
  title: string;
  subtitle?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const { theme } = useTheme();
  return (
    <Appear style={styles.emptyState}>
      {artwork ?? <View style={[styles.emptyIcon, { backgroundColor: theme.accentSoft }]}>
        <Icon size={31} color={theme.accent} strokeWidth={1.75} />
        <View style={[styles.emptyDot, { backgroundColor: theme.coral, borderColor: theme.bg }]} />
      </View>}
      <Text style={[styles.emptyTitle, { color: theme.text }]}>{title}</Text>
      {subtitle ? <Text style={[styles.emptySubtitle, { color: theme.textSecondary }]}>{subtitle}</Text> : null}
      {actionLabel && onAction ? (
        <Button label={actionLabel} onPress={onAction} style={styles.emptyAction} />
      ) : null}
    </Appear>
  );
}

/** 分段控件：滑块带弹簧位移，切换不再是硬切 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  disabled = false
}: {
  disabled?: boolean;
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
}) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  const thumbX = useRef(new Animated.Value(0)).current;

  const index = Math.max(
    0,
    options.findIndex((option) => option.value === value)
  );
  const count = options.length;
  const thumbWidth = width > 0 ? (width - SEGMENT_PAD * 2 - SEGMENT_GAP * (count - 1)) / count : 0;

  useEffect(() => () => thumbX.stopAnimation(), [thumbX]);

  useEffect(() => {
    const next = index * (thumbWidth + SEGMENT_GAP);
    if (reduced) { thumbX.setValue(next); return; }
    const animation = Animated.spring(thumbX, {
      toValue: next,
      useNativeDriver: true,
      speed: 28,
      bounciness: 4
    });
    animation.start();
    return () => animation.stop();
  }, [index, reduced, thumbWidth, thumbX]);

  return (
    <View
      style={[styles.segmented, { backgroundColor: ios ? "transparent" : theme.bgSubtle }]}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {thumbWidth > 0 ? (
        <Animated.View
          style={[
            styles.segmentThumb,
            { width: thumbWidth, backgroundColor: theme.accent, transform: [{ translateX: thumbX }] },
            ios && { width: 28, height: 2.5, shadowOpacity: 0, top: 41, left: SEGMENT_PAD + (thumbWidth - 28) / 2 }
          ]}
        />
      ) : null}
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            disabled={disabled}
            accessibilityLabel={option.label}
            accessibilityState={{ selected: active }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => undefined);
              onChange(option.value);
            }}
            style={styles.segmentItem}
          >
            <Text
              style={[styles.segmentLabel, { color: active ? (ios ? theme.text : theme.accentContrast) : theme.textSecondary }]}
              numberOfLines={1}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const SEGMENT_PAD = 3;
const SEGMENT_GAP = 3;

/** Long choices and forms dock above the keyboard. Short confirmations stay centered. */
export function Sheet({
  visible, onClose, onBack, onDismiss, title, right, art, centered = false, page = false, dismissible = true, children
}: {
  visible: boolean;
  onClose: () => void;
  onBack?: () => void;
  onDismiss?: () => void;
  title: string;
  art: Spot;
  centered?: boolean;
  page?: boolean;
  right?: ReactNode;
  dismissible?: boolean;
  children: ReactNode;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const close = () => { if (visible && dismissible) onClose(); };
  const back = () => { if (visible && dismissible) (onBack ?? onClose)(); };
  const [progress] = useState(() => new Animated.Value(0));
  const [mounted, setMounted] = useState(visible);
  const keyboard = useSheetKeyboardLayout({ enabled: mounted && visible, insetsBottom: insets.bottom, insetsTop: insets.top });
  const [lift] = useState(() => new Animated.Value(0));
  const [drag] = useState(() => new Animated.Value(0));
  const gesture = useRef({ enabled: false, page: false, back, close, reduced });
  gesture.current = { enabled: visible && dismissible && !centered, page: ios && page, back, close, reduced };

  // Sheets respond at the grabber, full pages only at the leading edge.
  // Keep vertical list gestures and interactive keyboard dismissal independent.
  const [handle] = useState(() => {
    const reset = () => {
      if (gesture.current.reduced) drag.setValue(0);
      else Animated.spring(drag, { toValue: 0, bounciness: 2, speed: 30, useNativeDriver: true }).start();
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, { x0, dx, dy }) => gesture.current.enabled && gesture.current.page &&
        x0 < 30 && dx > 9 && dx > Math.abs(dy) * 1.4,
      onMoveShouldSetPanResponder: (_, { dy, dx }) => gesture.current.enabled && !gesture.current.page && dy > 7 && dy > Math.abs(dx),
      onPanResponderMove: (_, { dx, dy }) => {
        if (gesture.current.enabled && !gesture.current.reduced) drag.setValue(Math.max(0, gesture.current.page ? dx : dy));
      },
      onPanResponderRelease: (_, { dx, dy, vx, vy }) => {
        const g = gesture.current;
        if (g.enabled && g.page && (dx > 90 || (dx > 30 && vx > .7))) g.back();
        else if (g.enabled && !g.page && (dy > 82 || (dy > 30 && vy > .8))) g.close();
        else reset();
      },
      onPanResponderTerminate: reset
    });
  });
  useEffect(() => {
    if (visible) drag.setValue(0);
    return () => drag.stopAnimation();
  }, [drag, visible, dismissible, centered, page, title]);
  useEffect(() => {
    if (!visible) return;
    if (ios) return;
    if (reduced) { lift.setValue(keyboard.lift); return; }
    const animation = Animated.timing(lift, {
      toValue: keyboard.lift, duration: keyboard.lift > 0 ? 220 : 150,
      easing: Easing.out(Easing.cubic), useNativeDriver: true
    });
    animation.start();
    return () => animation.stop();
  }, [keyboard.lift, lift, reduced, visible]);

  // A parent can clear its selection immediately. Keep only the last committed
  // presentation during dismissal so the outgoing surface never flashes blank.
  const frame = { children, title, art, right, page: ios && page, centered, dismissible, onBack, keyboard };
  const last = useRef<typeof frame | null>(null);
  useLayoutEffect(() => {
    if (visible) last.current = frame;
    else if (!mounted) last.current = null;
  });
  useEffect(() => {
    if (reduced) {
      progress.setValue(visible ? 1 : 0);
      setMounted(visible);
      return;
    }
    if (visible) setMounted(true);
    const animation = ios && visible ? Animated.spring(progress, {
      toValue: 1, speed: 26, bounciness: 2, overshootClamping: true, useNativeDriver: true
    }) : Animated.timing(progress, {
      toValue: visible ? 1 : 0, duration: visible ? 285 : 175,
      easing: visible ? Easing.bezier(.18, .88, .22, 1) : Easing.in(Easing.quad),
      useNativeDriver: true
    });
    animation.start(({ finished }) => {
      if (finished && !visible) setMounted(false);
    });
    return () => animation.stop();
  }, [progress, reduced, visible]);

  // Keep the native Modal component alive until UIKit emits onDismiss.
  const presented = mounted && (visible || !reduced);
  if (!presented && !(ios && onDismiss)) return null;
  const scene = visible ? frame : last.current ?? frame;
  const modal = scene.centered;
  const tight = scene.keyboard.maxHeight < 315;
  const inset = ios && !modal ? 0 : 8;
  const dim = ios && !modal ? Animated.multiply(progress, drag.interpolate({
    inputRange: [0, 230], outputRange: [1, .25], extrapolate: "clamp"
  })) : progress;
  const slide = progress.interpolate({ inputRange: [0, 1], outputRange: [modal ? 12 : ios ? 180 : 104, 0] });
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [modal ? .92 : .985, 1] });
  // The center of the usable area moves by half the keyboard height.
  const translateY = Animated.subtract(Animated.add(slide, drag), modal ? Animated.multiply(lift, 0.5) : lift);
  return (
    <Modal transparent visible={presented} animationType="none" onRequestClose={back} onDismiss={onDismiss}>
      <View style={[styles.sheetRoot, { justifyContent: modal ? "center" : "flex-end",
        paddingBottom: ios ? scene.keyboard.lift : 0,
        paddingLeft: insets.left + (modal ? 20 : inset), paddingRight: insets.right + (modal ? 20 : inset) }]}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay, opacity: dim }]}>
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={close} />
        </Animated.View>
        <Animated.View
          {...(scene.page ? handle.panHandlers : {})}
          accessibilityViewIsModal
          onAccessibilityEscape={back}
          pointerEvents={visible ? "auto" : "none"}
          style={[styles.sheet, {
            backgroundColor: theme.bgElevated, borderColor: theme.border,
            maxWidth: modal ? (ios ? 355 : 430) : 600, maxHeight: Math.max(1, scene.keyboard.maxHeight - 8),
            marginBottom: modal ? 0 : inset,
            ...(ios && { borderCurve: "continuous", borderRadius: modal ? 22 : 24, borderWidth: 0 }),
            paddingBottom: modal ? 4 : Math.max(0, scene.keyboard.paddingBottom - 12),
            opacity: progress, transform: [{ translateY }, { scale }],
            ...(ios && !modal && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }),
            ...(scene.page && { borderRadius: 0, maxWidth: "100%", height: "100%", maxHeight: "100%",
              paddingTop: insets.top, backgroundColor: theme.bg,
              transform: [{ translateX: Animated.add(drag, progress.interpolate({ inputRange: [0, 1], outputRange: [310, 0] })) }] })
          }]}
        >
          <View {...(!scene.page ? handle.panHandlers : {})}>
            {!modal && !scene.page && !tight ? <View style={styles.grabberWrap} accessible={false}>
              <View style={[styles.grabber, { backgroundColor: scene.dismissible ? theme.borderStrong : "transparent" }]} />
            </View> : null}
            <View style={[styles.sheetHeader, modal && styles.dialogHeader, modal && ios && { paddingHorizontal: 43, paddingVertical: 20 }, tight && styles.shortHeader]}>
              {(scene.onBack || scene.page) && !modal ? <IconButton icon={ChevronLeft} label="返回上一步" onPress={back} disabled={!scene.dismissible} /> : null}
              {!ios && !tight && (modal || !scene.onBack) ? <Appear key={scene.art} offset={6}>
                <SpotArt kind={scene.art} size={modal ? 84 : 53} />
              </Appear> : null}
              <Text accessibilityRole="header" style={[styles.sheetTitle, modal ? styles.dialogTitle : styles.flexTitle,
                { color: theme.text }, scene.page && { textAlign: "center", fontSize: 17 }]}>{scene.title}</Text>
              <View style={[styles.headerRight, modal && styles.dialogClose, scene.page && { minWidth: 44 }]}>
                {scene.right}
                {scene.dismissible && !scene.page ? <PressableScale accessibilityLabel="关闭" onPress={close} style={styles.iconButton}>
                  <View style={[styles.closeDisc, { backgroundColor: theme.bgSubtle }]}>
                    <X size={17} color={theme.textSecondary} strokeWidth={2.3} />
                  </View>
                </PressableScale> : null}
              </View>
            </View>
          </View>
          <Appear key={ios ? scene.title : scene.art} sideways={scene.page} offset={scene.page ? 28 : 7} style={[styles.sheetContent, scene.page && { flex: 1 }]}>{scene.children}</Appear>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  headerRight: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.s,
    borderWidth: StyleSheet.hairlineWidth
  },
  buttonLabel: { fontWeight: "600", letterSpacing: 0.1, flexShrink: 1, textAlign: "center" },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.pill
  },
  field: { gap: spacing.xs },
  fieldIconWrap: { position: "relative" },
  fieldIcon: { position: "absolute", left: spacing.m, top: 0, bottom: 0, justifyContent: "center", zIndex: 1 },
  fieldInputWithIcon: { paddingLeft: spacing.m + 26 },
  fieldLabel: { ...typeScale.footnote, fontWeight: "600" },
  fieldInput: {
    minHeight: 52,
    borderRadius: radius.m,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s,
    fontSize: 16
  },
  fieldInputMultiline: { minHeight: 96, textAlignVertical: "top" },
  fieldHint: { ...typeScale.caption, fontWeight: "400" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 5,
    borderRadius: radius.pill,
    paddingHorizontal: 9,
    paddingVertical: 4
  },
  pillLabel: { fontSize: 11, fontWeight: "600" },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s + 2
  },
  bannerText: { flex: 1, fontSize: 13, lineHeight: 18 },
  emptyState: {
    alignItems: "center",
    gap: spacing.s,
    paddingVertical: 36,
    paddingHorizontal: spacing.xl
  },
  emptyDot: { position: "absolute", width: 18, height: 18, borderRadius: 9, borderWidth: 3, top: -2, right: 0 },
  emptyIcon: {
    width: 72,
    height: 72,
    borderRadius: radius.xl,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.s
  },
  emptyTitle: { ...typeScale.title, textAlign: "center" },
  emptySubtitle: { ...typeScale.callout, textAlign: "center", maxWidth: 300, lineHeight: 22 },
  emptyAction: { marginTop: spacing.m },
  segmented: {
    flexDirection: "row",
    borderRadius: radius.m,
    padding: SEGMENT_PAD,
    gap: SEGMENT_GAP
  },
  segmentThumb: {
    position: "absolute",
    top: SEGMENT_PAD,
    left: SEGMENT_PAD,
    height: ios ? 37 : 44,
    ...(ios && { shadowOpacity: .12, shadowColor: "#000000", shadowOffset: { width: 0, height: 1 }, shadowRadius: 3 }),
    borderRadius: radius.s
  },
  segmentItem: {
    flex: 1,
    height: ios ? 37 : 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.s
  },
  segmentLabel: { fontSize: 13, fontWeight: "600" },
  sheetRoot: { flex: 1 },
  sheet: {
    alignSelf: "center", width: "100%", borderRadius: 28,
    borderWidth: StyleSheet.hairlineWidth, overflow: "hidden"
  },
  sheetContent: { flexShrink: 1, minHeight: 0 },
  grabberWrap: { alignItems: "center", paddingTop: 9, paddingBottom: 3 },
  grabber: { width: 38, height: 4, borderRadius: radius.pill },
  sheetHeader: {
    flexShrink: 0, flexDirection: "row", alignItems: "center", gap: spacing.s,
    paddingLeft: spacing.l, paddingRight: spacing.s, paddingVertical: 10
  },
  shortHeader: { paddingVertical: 2, minHeight: 48 },
  dialogHeader: { flexDirection: "column", paddingTop: 18, paddingHorizontal: 42, gap: 6, paddingBottom: 14 },
  dialogTitle: { textAlign: "center" },
  flexTitle: { flex: 1 },
  dialogClose: { position: "absolute", top: 7, right: 7 },
  closeDisc: { width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center" },
  sheetTitle: { fontSize: 20, lineHeight: 27, fontWeight: "700" },
  typingDots: { flexDirection: "row", alignItems: "center", gap: 5, height: 18 },
  typingDot: { width: 6, height: 6, borderRadius: 3 }
});
