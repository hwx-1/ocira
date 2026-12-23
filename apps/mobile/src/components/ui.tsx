import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Image,
  Modal,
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
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  X
} from "lucide-react-native";
import type { Tone } from "../lib/format";
import { useSheetKeyboardLayout } from "../lib/use-sheet-keyboard";
import { useTheme } from "../theme/ThemeProvider";
import { motion, pressScale, radius, spacing, typeScale } from "../theme/tokens";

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
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={{ minWidth: 48, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.5 : 1 }}
    >
      <View style={{ width: 42, height: 24, borderRadius: 12, justifyContent: "center", paddingHorizontal: 3,
        alignItems: value ? "flex-end" : "flex-start", backgroundColor: value ? theme.accent : theme.borderStrong }}>
        <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: value ? theme.accentContrast : theme.bg }} />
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
  style
}: {
  children: ReactNode;
  delay?: number;
  offset?: number;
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

  return (
    <Animated.View
      style={[
        style,
        {
          opacity: reduced ? 1 : progress,
          transform: [{ translateY: reduced ? 0 : progress.interpolate({ inputRange: [0, 1], outputRange: [offset, 0] }) }]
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

export function Screen({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { theme } = useTheme();
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={[styles.screen, { backgroundColor: theme.bg }, style]}>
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
        return { bg: theme.bg, fg: theme.text, border: theme.borderStrong };
      case "danger":
        return { bg: theme.redBg, fg: theme.red, border: theme.redBg };
      case "success":
        return { bg: theme.green, fg: "#ffffff", border: theme.green };
      default:
        return { bg: "transparent", fg: theme.textSecondary, border: "transparent" };
    }
  })();

  const minHeight = size === "sm" ? 44 : size === "lg" ? 50 : 44;
  const iconSize = size === "sm" ? 14 : 17;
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
      <Text style={[styles.buttonLabel, { color: palette.fg, fontSize: size === "sm" ? 13 : 15 }]}>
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
          backgroundColor: theme.bgSubtle,
          borderColor: error ? theme.red : focused ? theme.accent : "transparent",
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
            <Icon size={17} color={focused ? theme.text : theme.textTertiary} strokeWidth={2} />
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
  title,
  subtitle,
  actionLabel,
  onAction
}: {
  icon: IconComponent;
  title: string;
  subtitle?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const { theme } = useTheme();
  return (
    <Appear style={styles.emptyState}>
      <View style={[styles.emptyIcon, { backgroundColor: theme.accentSoft }]}>
        <Icon size={26} color={theme.textSecondary} strokeWidth={1.8} />
      </View>
      <Text style={[styles.emptyTitle, { color: theme.text }]}>{title}</Text>
      {subtitle ? <Text style={[styles.emptySubtitle, { color: theme.textTertiary }]}>{subtitle}</Text> : null}
      {actionLabel && onAction ? (
        <Button label={actionLabel} onPress={onAction} variant="secondary" size="sm" style={styles.emptyAction} />
      ) : null}
    </Appear>
  );
}

/** 分段控件：滑块带弹簧位移，切换不再是硬切 */
export function Segmented<T extends string>({
  options,
  value,
  onChange
}: {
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
      style={[styles.segmented, { backgroundColor: theme.bgActive }]}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {thumbWidth > 0 ? (
        <Animated.View
          style={[
            styles.segmentThumb,
            { width: thumbWidth, backgroundColor: theme.accent, transform: [{ translateX: thumbX }] }
          ]}
        />
      ) : null}
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityLabel={option.label}
            accessibilityState={{ selected: active }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => undefined);
              onChange(option.value);
            }}
            style={styles.segmentItem}
          >
            <Text
              style={[styles.segmentLabel, { color: active ? theme.accentContrast : theme.textSecondary }]}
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

/** 底部抽屉：遮罩淡入 + 面板上滑，替代系统 slide 动画 */
export function Sheet({
  visible,
  onClose,
  title,
  right,
  dismissible = true,
  children
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  right?: ReactNode;
  dismissible?: boolean;
  children: ReactNode;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const close = () => { if (visible && dismissible) onClose(); };
  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(visible);
  // Modal 里的抽屉不会自动躲开键盘：iOS 需要按键盘高度把面板顶上去
  const keyboard = useSheetKeyboardLayout({ enabled: mounted && visible, insetsBottom: insets.bottom, insetsTop: insets.top });
  const liftProgress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.timing(liftProgress, {
      toValue: keyboard.lift,
      duration: reduced ? 0 : keyboard.lift > 0 ? 220 : 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true
    });
    animation.start();
    return () => animation.stop();
  }, [keyboard.lift, liftProgress, reduced]);

  useEffect(() => {
    if (reduced) {
      progress.setValue(visible ? 1 : 0);
      setMounted(visible);
      return;
    }
    if (visible) setMounted(true);
    const animation = Animated.timing(progress, {
      toValue: visible ? 1 : 0,
      duration: visible ? motion.base : motion.fast,
      easing: visible ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true
    });
    animation.start(({ finished }) => {
      if (finished && !visible) setMounted(false);
    });
    return () => animation.stop();
  }, [progress, reduced, visible]);

  if (!mounted) return null;

  const slideY = progress.interpolate({ inputRange: [0, 1], outputRange: [24, 0] });
  const liftY = Animated.multiply(liftProgress, -1);

  return (
    <Modal transparent visible animationType="none" onRequestClose={close}>
      <View style={styles.sheetRoot}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay, opacity: progress }]}>
          <Pressable accessible={false} importantForAccessibility="no" style={StyleSheet.absoluteFill} onPress={close} />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          onAccessibilityEscape={close}
          pointerEvents={visible ? "auto" : "none"}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.bgElevated,
              borderTopColor: theme.border,
              opacity: progress,
              paddingBottom: keyboard.paddingBottom,
              maxHeight: keyboard.maxHeight,
              transform: [{ translateY: Animated.add(slideY, liftY) }]
            }
          ]}
        >
          <View style={styles.grabberWrap} accessible={false}>
            <View style={[styles.grabber, { backgroundColor: theme.borderStrong }]} />
          </View>
          <View style={styles.sheetHeader}>
            <Text accessibilityRole="header" style={[styles.sheetTitle, { color: theme.text }]}>{title}</Text>
            <View style={styles.headerRight}>
              {right}
              {dismissible ? <IconButton icon={X} label="关闭" onPress={close} variant="bare" /> : null}
            </View>
          </View>
          {children}
        </Animated.View>
      </View>
    </Modal>
  );
}

/** 应用徽标：与桌面端一致的 ocira 图标，用于登录页与空状态 */
export function AppMark({ size = 56 }: { size?: number }) {
  return (
    <Image
      source={require("../../assets/icon.png")}
      accessibilityLabel="ocira"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.24) }}
    />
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
    borderRadius: radius.m,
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
  fieldLabel: { ...typeScale.caption, fontWeight: "600" },
  fieldInput: {
    minHeight: 46,
    borderRadius: radius.m,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s,
    fontSize: 15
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
    paddingVertical: 56,
    paddingHorizontal: spacing.xl
  },
  emptyIcon: {
    width: 60,
    height: 60,
    borderRadius: radius.xl,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.s
  },
  emptyTitle: { ...typeScale.headline },
  emptySubtitle: { ...typeScale.footnote, textAlign: "center", lineHeight: 19 },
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
    height: 32,
    borderRadius: radius.s
  },
  segmentItem: {
    flex: 1,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.s
  },
  segmentLabel: { fontSize: 13, fontWeight: "600" },
  sheetRoot: { flex: 1, justifyContent: "flex-end" },
  sheet: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  grabberWrap: {
    alignItems: "center",
    paddingTop: spacing.s + 2,
    paddingBottom: 2
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: radius.pill
  },
  sheetHeader: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.s
  },
  sheetTitle: { flex: 1, ...typeScale.headline },
  typingDots: { flexDirection: "row", alignItems: "center", gap: 5, height: 18 },
  typingDot: { width: 6, height: 6, borderRadius: 3 }
});
