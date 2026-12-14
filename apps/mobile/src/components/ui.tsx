import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import {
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
  type TextStyle,
  type ViewStyle
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  X
} from "lucide-react-native";
import type { Tone } from "../lib/format";
import { useSheetKeyboardLayout } from "../lib/use-sheet-keyboard";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, motion, pressScale, radius, shadow, spacing, typeScale } from "../theme/tokens";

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

/* ------------------------------------------------------------------ 动效基础 */

/** 按下时整体缩放的按压容器：所有可点区域统一用它，保证触感反馈一致 */
export function PressableScale({
  children,
  onPress,
  style,
  containerStyle,
  disabled,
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

  // 卸载时停掉还在跑的弹簧，避免原生动画节点继续向 JS 推送（会刷警告）
  useEffect(() => () => scale.stopAnimation(), [scale]);

  const spring = (toValue: number) =>
    Animated.spring(scale, { toValue, useNativeDriver: true, speed: 50, bounciness: 0 }).start();

  const resolvedStyle = typeof style === "function" ? style(pressed) : style;

  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      style={containerStyle}
      onPressIn={() => {
        setPressed(true);
        spring(scaleTo);
      }}
      onPressOut={() => {
        setPressed(false);
        spring(1);
      }}
      onPress={() => {
        if (haptic !== undefined) void Haptics.impactAsync(haptic);
        onPress?.();
      }}
      {...rest}
    >
      <Animated.View style={[resolvedStyle, { transform: [{ scale }] }]}>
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
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: motion.slow,
      delay,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true
    });
    animation.start();
    return () => animation.stop();
  }, [delay, progress]);

  return (
    <Animated.View
      style={[
        style,
        {
          opacity: progress,
          transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [offset, 0] }) }]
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
  useEffect(() => {
    if (!pulse) return;
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 1600, easing: Easing.out(Easing.quad), useNativeDriver: true })
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, value]);

  return (
    <View style={{ width: size, height: size }}>
      {pulse ? (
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
  useEffect(() => {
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
  }, [values]);

  return (
    <View style={styles.typingDots}>
      {values.map((value, index) => (
        <Animated.View
          key={index}
          style={[
            styles.typingDot,
            {
              backgroundColor: color,
              opacity: value.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }),
              transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [0, -3] }) }]
            }
          ]}
        />
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------ 布局 */

/** 图标容器：圆角方块 + 语义底色，让图标不再孤立悬浮 */
export function IconTile({
  icon: Icon,
  tone = "neutral",
  size = 36,
  iconSize
}: {
  icon: IconComponent;
  tone?: Tone;
  size?: number;
  iconSize?: number;
}) {
  const { theme } = useTheme();
  const colors = toneColors(theme, tone);
  return (
    <View
      style={[
        styles.iconTile,
        { width: size, height: size, borderRadius: Math.round(size * 0.3), backgroundColor: colors.bg }
      ]}
    >
      <Icon size={iconSize ?? Math.round(size * 0.5)} color={colors.fg} strokeWidth={2} />
    </View>
  );
}

export function Divider() {
  const { theme } = useTheme();
  return <View style={[styles.divider, { backgroundColor: theme.border }]} />;
}

export function Screen({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { theme } = useTheme();
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={[styles.screen, { backgroundColor: theme.bg }, style]}>
      {children}
    </SafeAreaView>
  );
}

/**
 * 页头：Tab 主页面用大标题；带 onBack 时切成紧凑导航条（返回键 + 居中标题 + 右侧操作）。
 */
export function Header({
  title,
  subtitle,
  right,
  onBack,
  leading
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  onBack?: () => void;
  leading?: ReactNode;
}) {
  const { theme } = useTheme();

  if (onBack) {
    return (
      <View style={[styles.navHeader, { borderBottomColor: theme.border }]}>
        <PressableScale
          accessibilityLabel="返回"
          onPress={onBack}
          hitSlop={8}
          scaleTo={pressScale.strong}
          style={[styles.navBack, { backgroundColor: theme.accentSoft }]}
        >
          <ChevronLeft size={20} color={theme.text} strokeWidth={2.2} />
        </PressableScale>
        <View style={styles.navTitleWrap}>
          <Text style={[styles.navTitle, { color: theme.text }]} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={[styles.navSubtitle, { color: theme.textTertiary }]} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        <View style={styles.headerRight}>{right}</View>
      </View>
    );
  }

  return (
    <View style={styles.header}>
      <View style={styles.headerText}>
        {leading ? <View style={styles.headerLeading}>{leading}</View> : null}
        <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.headerSubtitle, { color: theme.textTertiary }]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right ? <View style={styles.headerRight}>{right}</View> : null}
    </View>
  );
}

export function Card({
  children,
  style,
  variant = "subtle",
  padded = true
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  variant?: "subtle" | "plain" | "elevated";
  padded?: boolean;
}) {
  const { theme } = useTheme();
  const background = variant === "subtle" ? theme.bgSubtle : theme.bgElevated;
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: background, borderColor: theme.border },
        variant === "elevated" ? shadow("floating", theme) : null,
        padded ? null : styles.cardFlush,
        style
      ]}
    >
      {children}
    </View>
  );
}

export function SectionTitle({ children, right, icon: Icon }: { children: ReactNode; right?: ReactNode; icon?: IconComponent }) {
  const { theme } = useTheme();
  return (
    <View style={styles.sectionTitleRow}>
      <View style={styles.sectionTitleLeft}>
        {Icon ? <Icon size={15} color={theme.textSecondary} strokeWidth={2} /> : null}
        <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>{children}</Text>
      </View>
      {right}
    </View>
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

  const height = size === "sm" ? 34 : size === "lg" ? 50 : 44;
  const iconSize = size === "sm" ? 14 : 17;
  const inactive = disabled || loading;

  return (
    <PressableScale
      accessibilityLabel={accessibilityLabel ?? label}
      disabled={inactive}
      onPress={onPress}
      containerStyle={style}
      scaleTo={pressScale.strong}
      haptic={variant === "primary" || variant === "success" ? Haptics.ImpactFeedbackStyle.Light : undefined}
      style={[
        styles.button,
        {
          height,
          paddingHorizontal: size === "sm" ? spacing.m : spacing.l,
          backgroundColor: palette.bg,
          borderColor: palette.border,
          opacity: disabled ? 0.4 : 1
        },
        variant === "primary" ? shadow("card", theme) : null,
        style
      ]}
    >
      {loading ? <ActivityIndicator size="small" color={palette.fg} /> : null}
      {!loading && Icon ? <Icon size={iconSize} color={palette.fg} strokeWidth={2} /> : null}
      <Text style={[styles.buttonLabel, { color: palette.fg, fontSize: size === "sm" ? 13 : 15 }]} numberOfLines={1}>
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
      placeholderTextColor={theme.textTertiary}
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
          backgroundColor: theme.bg,
          borderColor: error ? theme.red : focused ? theme.accent : theme.borderStrong,
          borderWidth: focused || error ? 1.5 : StyleSheet.hairlineWidth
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
      {error ? <Text style={[styles.fieldHint, { color: theme.red }]}>{error}</Text> : null}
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
      <Text style={[styles.bannerText, { color: colors.fg }]}>{text}</Text>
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

export function Row({
  title,
  subtitle,
  right,
  icon: Icon,
  iconTone = "neutral",
  onPress,
  first,
  last,
  chevron
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  icon?: IconComponent;
  iconTone?: Tone;
  onPress?: () => void;
  first?: boolean;
  last?: boolean;
  chevron?: boolean;
}) {
  const { theme } = useTheme();
  const content = (pressed: boolean) => (
    <View
      style={[
        styles.row,
        {
          borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: theme.border,
          backgroundColor: pressed ? theme.bgHover : "transparent"
        }
      ]}
    >
      {Icon ? <IconTile icon={Icon} tone={iconTone} size={32} /> : null}
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.rowSubtitle, { color: theme.textTertiary }]} numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right}
      {chevron ? <ChevronRight size={17} color={theme.textTertiary} strokeWidth={2} /> : null}
    </View>
  );

  if (!onPress) return content(false);
  return (
    <PressableScale onPress={onPress} scaleTo={pressScale.subtle} accessibilityLabel={title}>
      {content}
    </PressableScale>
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
    Animated.spring(thumbX, {
      toValue: index * (thumbWidth + SEGMENT_GAP),
      useNativeDriver: true,
      speed: 28,
      bounciness: 4
    }).start();
  }, [index, thumbWidth, thumbX]);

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
              void Haptics.selectionAsync();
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
  children
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const progress = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(visible);
  // Modal 里的抽屉不会自动躲开键盘：iOS 需要按键盘高度把面板顶上去
  const keyboard = useSheetKeyboardLayout({ enabled: mounted && visible, insetsBottom: insets.bottom });
  const liftProgress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(liftProgress, {
      toValue: keyboard.lift,
      duration: keyboard.lift > 0 ? 240 : 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true
    }).start();
  }, [keyboard.lift, liftProgress]);

  useEffect(() => {
    if (visible) {
      setMounted(true);
      Animated.timing(progress, {
        toValue: 1,
        duration: motion.base + 60,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true
      }).start();
      return;
    }
    const animation = Animated.timing(progress, {
      toValue: 0,
      duration: motion.fast + 40,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true
    });
    animation.start(({ finished }) => {
      if (finished) setMounted(false);
    });
    return () => animation.stop();
  }, [progress, visible]);

  if (!mounted) return null;

  const slideY = progress.interpolate({ inputRange: [0, 1], outputRange: [640, 0] });
  const liftY = Animated.multiply(liftProgress, -1);

  return (
    <Modal transparent visible animationType="none" onRequestClose={onClose}>
      <View style={styles.sheetRoot}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay, opacity: progress }]}>
          <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="关闭" onPress={onClose} />
        </Animated.View>
        <Animated.View
          style={[
            styles.sheet,
            shadow("floating", theme),
            {
              backgroundColor: theme.bgElevated,
              paddingBottom: keyboard.paddingBottom,
              maxHeight: keyboard.maxHeight,
              transform: [{ translateY: Animated.add(slideY, liftY) }]
            }
          ]}
        >
          <View style={[styles.sheetGrabber, { backgroundColor: theme.borderStrong }]} />
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: theme.text }]}>{title}</Text>
            <View style={styles.headerRight}>
              {right}
              <IconButton icon={X} label="关闭" onPress={onClose} variant="soft" />
            </View>
          </View>
          {children}
        </Animated.View>
      </View>
    </Modal>
  );
}

export function MonoText({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  const { theme } = useTheme();
  return <Text style={[styles.mono, { color: theme.textSecondary }, style]}>{children}</Text>;
}

export function KeyValue({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const { theme } = useTheme();
  return (
    <View style={styles.keyValue}>
      <Text style={[styles.keyValueLabel, { color: theme.textTertiary }]}>{label}</Text>
      <Text
        style={[styles.keyValueValue, { color: theme.text }, mono ? { fontFamily: monoFont, fontSize: 12 } : null]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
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
  header: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: spacing.m,
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.m
  },
  headerText: { flex: 1, gap: 3 },
  headerLeading: { marginBottom: spacing.s },
  headerTitle: { ...typeScale.largeTitle, letterSpacing: -0.4 },
  headerSubtitle: { ...typeScale.footnote },
  headerRight: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  navHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingHorizontal: spacing.m,
    paddingTop: spacing.s,
    paddingBottom: spacing.s,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  navBack: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.pill
  },
  navTitleWrap: { flex: 1, gap: 1 },
  navTitle: { ...typeScale.headline },
  navSubtitle: { ...typeScale.caption, fontWeight: "400" },
  card: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.l,
    gap: spacing.m
  },
  cardFlush: { padding: 0, gap: 0, overflow: "hidden" },
  sectionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s
  },
  sectionTitleLeft: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  sectionTitle: { ...typeScale.footnote, fontWeight: "600" },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  buttonLabel: { fontWeight: "600", letterSpacing: 0.1 },
  iconButton: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.pill
  },
  iconTile: { alignItems: "center", justifyContent: "center" },
  divider: { height: StyleSheet.hairlineWidth, width: "100%" },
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingHorizontal: spacing.l,
    paddingVertical: spacing.m
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { ...typeScale.body, fontWeight: "500" },
  rowSubtitle: { ...typeScale.caption, fontWeight: "400" },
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
    borderTopRightRadius: radius.xl
  },
  sheetGrabber: {
    width: 38,
    height: 5,
    borderRadius: radius.pill,
    alignSelf: "center",
    marginTop: spacing.s
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingHorizontal: spacing.l,
    paddingTop: spacing.m,
    paddingBottom: spacing.s
  },
  sheetTitle: { flex: 1, ...typeScale.headline },
  mono: { fontFamily: monoFont, fontSize: 12 },
  keyValue: { gap: 3 },
  keyValueLabel: { ...typeScale.caption, fontWeight: "400" },
  keyValueValue: { ...typeScale.callout },
  typingDots: { flexDirection: "row", alignItems: "center", gap: 5, height: 18 },
  typingDot: { width: 6, height: 6, borderRadius: 3 }
});
