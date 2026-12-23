import * as Haptics from "expo-haptics";
import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { ArrowUp, AudioLines, Camera, Check, ChevronLeft, ChevronRight, Image as ImageIcon, Paperclip, Plus, Square, X } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { Appear, PressableScale, StatusDot, useReducedMotion, type IconComponent } from "./ui";

/** 图标按钮共享 44pt 点击区域，按压时才亮起。 */
export function CircleButton({
  icon: Icon,
  label,
  onPress,
  disabled
}: {
  icon: IconComponent;
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  /** 兼容既有调用，所有图标现在都使用无框样式。 */
  flat?: boolean;
}) {
  const { theme } = useTheme();
  return (
    <PressableScale
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      scaleTo={pressScale.strong}
      haptic={Haptics.ImpactFeedbackStyle.Light}
      style={(pressed) => [
        styles.circleBtn,
        pressed ? { backgroundColor: theme.bgHover } : null,
        disabled ? styles.disabled : null
      ]}
    >
      <Icon size={19} color={theme.text} strokeWidth={1.9} />
    </PressableScale>
  );
}

/** A single, unboxed cluster; no visual divider between adjacent actions. */
export function PillGroup({ children }: { children: ReactNode }) {
  return <View style={styles.pillGroup}>{children}</View>;
}

export function TopBar({
  left,
  title,
  subtitle,
  titleNode,
  right,
  onBack,
  bordered = false
}: {
  left?: ReactNode;
  title?: string;
  subtitle?: string;
  titleNode?: ReactNode;
  right?: ReactNode;
  onBack?: () => void;
  bordered?: boolean;
}) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.topBar,
        { backgroundColor: theme.bgGlass },
        bordered && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }
      ]}
    >
      <View style={styles.topSideLeft}>
        {onBack ? <CircleButton icon={ChevronLeft} label="返回" onPress={onBack} /> : left}
      </View>
      {titleNode ? (
        <View style={styles.topCenter}>{titleNode}</View>
      ) : title ? (
        <View style={styles.topCenter}>
          <Text accessibilityRole="header" style={[styles.topTitle, { color: theme.text }]} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={[styles.topSubtitle, { color: theme.textTertiary }]} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
      ) : (
        <View style={styles.flex} />
      )}
      <View style={styles.topSideRight}>{right}</View>
    </View>
  );
}

/** 极简无边框列表行：对齐设计稿细分割线行结构 */
export function ListRow({
  icon: Icon,
  iconColor,
  dotColor,
  dotPulse = false,
  title,
  subtitle,
  time,
  chevron = false,
  right,
  onPress,
  destructive = false,
  hideBorder = true,
  accessibilityLabel,
  selected,
  disabled,
  children
}: {
  icon?: IconComponent;
  iconColor?: string;
  dotColor?: string;
  dotPulse?: boolean;
  title: string;
  subtitle?: string;
  time?: string;
  chevron?: boolean;
  right?: ReactNode;
  onPress?: () => void;
  destructive?: boolean;
  hideBorder?: boolean;
  accessibilityLabel?: string;
  selected?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { theme } = useTheme();
  const inner = (pressed: boolean) => (
    <View
      style={[
        styles.listRow,
        disabled && styles.disabled,
        !hideBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border },
        pressed ? { backgroundColor: theme.bgSubtle } : null
      ]}
    >
      {Icon ? (
        <View style={styles.rowLead}>
          <Icon size={20} color={destructive ? theme.red : iconColor ?? theme.textSecondary} strokeWidth={1.8} />
        </View>
      ) : dotColor ? (
        <View style={styles.rowDotWrap}>
          <StatusDot color={dotColor} pulse={dotPulse} size={8} />
        </View>
      ) : null}
      <View style={styles.rowMain}>
        <Text
          style={[styles.rowTitle, { color: destructive ? theme.red : theme.text }]}
          numberOfLines={1}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.rowSub, { color: theme.textSecondary }]} numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
        {children}
      </View>
      {time ? (
        <Text style={[styles.rowTime, { color: theme.textTertiary }]} numberOfLines={1}>
          {time}
        </Text>
      ) : null}
      {right}
      {chevron ? <ChevronRight size={17} color={theme.textTertiary} strokeWidth={1.9} /> : null}
    </View>
  );

  if (!onPress) return inner(false);

  return (
    <PressableScale
      accessibilityLabel={accessibilityLabel ?? [title, subtitle].filter(Boolean).join("，")}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      scaleTo={pressScale.subtle}
    >
      {inner}
    </PressableScale>
  );
}

/** 区块小标题 + 可选右侧文字操作 */
export function SectionLabel({
  children,
  actionLabel,
  actionDisabled = false,
  onAction,
  style
}: {
  children: string;
  actionLabel?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const { theme } = useTheme();
  return (
    <View style={[styles.sectionRow, style]}>
      <Text accessibilityRole="header" style={[styles.sectionText, { color: theme.textSecondary }]}>{children}</Text>
      {actionLabel && onAction ? (
        <PressableScale onPress={onAction} disabled={actionDisabled} accessibilityState={{ busy: actionDisabled }}
          style={styles.sectionActionTarget} scaleTo={pressScale.subtle}>
          <Text style={[styles.sectionAction, { color: theme.blue }]}>{actionLabel}</Text>
        </PressableScale>
      ) : null}
    </View>
  );
}

/** 胶囊筛选标签组（全部 / 进行中 / 已结束 / 外观等），支持单行横向滚动与计数角标 */
export function FilterChips<T extends string>({
  options,
  value,
  groupLabel,
  onChange,
  disabled = false,
  horizontal = false
}: {
  options: Array<{ value: T; label: string; count?: number }>;
  value: T;
  groupLabel?: string;
  onChange: (next: T) => void;
  disabled?: boolean;
  horizontal?: boolean;
}) {
  const { theme } = useTheme();
  const content = options.map((option) => {
    const active = option.value === value;
    return (
      <PressableScale
        key={option.value}
        accessibilityLabel={option.count !== undefined ? `${option.label}，${option.count}` : option.label}
        accessibilityState={{ checked: active, disabled }}
        disabled={disabled}
        accessibilityRole="radio"
        onPress={() => {
          void Haptics.selectionAsync().catch(() => undefined);
          onChange(option.value);
        }}
        scaleTo={pressScale.subtle}
        style={[
          styles.chip,
          {
            backgroundColor: active ? theme.accent : theme.bgSubtle,
            borderColor: active ? theme.accent : theme.border
          }
        ]}
      >
        <Text style={[styles.chipText, { fontWeight: active ? "600" : "500", color: active ? theme.accentContrast : theme.textSecondary }]}>
          {option.label}
        </Text>
        {option.count !== undefined ? (
          <Text style={[styles.chipCount, { color: active ? theme.accentContrast : theme.textTertiary }]}>
            {option.count}
          </Text>
        ) : null}
      </PressableScale>
    );
  });

  if (horizontal) {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="radiogroup"
        accessibilityLabel={groupLabel}
        contentContainerStyle={styles.chipsHorizontal}
      >
        {content}
      </ScrollView>
    );
  }

  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={groupLabel} style={styles.chips}>
      {content}
    </View>
  );
}

function formatVoiceDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${rem < 10 ? "0" : ""}${rem}`;
}

/** 同一个输入区容纳附件、语音和发送动作。 */
export function PillComposer({
  value,
  onChangeText,
  placeholder = "问点什么",
  streaming = false,
  disabled = false,
  canSend,
  onSend,
  onStop,
  submitOnEnter = false,
  onPressPlus,
  plusActive = false,
  onFocusInput,
  onPressVoice,
  voiceListening = false,
  voiceElapsedSec = 0,
  voiceLevel = 0,
  onStopVoice,
  onCancelVoice,
  footnote,
  topSlot,
  leftSlot,
  bottomSlot
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  streaming?: boolean;
  disabled?: boolean;
  canSend?: boolean;
  onSend: () => void;
  onStop?: () => void;
  /**
   * 键盘回车键=发送（而不是换行）。用于对话进行中：按钮此时是停止键，
   * 用户输入内容后按键盘发送键会进入等待队列，停止必须点击停止按钮。
   */
  submitOnEnter?: boolean;
  onPressPlus?: () => void;
  plusActive?: boolean;
  onFocusInput?: () => void;
  onPressVoice?: () => void;
  voiceListening?: boolean;
  voiceElapsedSec?: number;
  voiceLevel?: number;
  onStopVoice?: () => void;
  onCancelVoice?: () => void;
  footnote?: string;
  topSlot?: ReactNode;
  leftSlot?: ReactNode;
  bottomSlot?: ReactNode;
}) {
  const { theme } = useTheme();
  const [focused, setFocused] = useState(false);
  const reducedMotion = useReducedMotion();
  const hasDraft = Boolean(value.trim());
  const allowSend = !disabled && !voiceListening && (canSend ?? hasDraft);

  const barMultipliers = [0.45, 0.85, 1, 0.72, 0.5];

  return (
    <View style={[styles.composerWrap, { backgroundColor: theme.bg }]}>
      <View
        style={[
          styles.composerCard,
          {
            backgroundColor: theme.bgSubtle,
            borderColor: voiceListening ? theme.red : focused ? theme.borderStrong : theme.border
          }
        ]}
      >
        {topSlot ? <View style={styles.composerTopSlot}>{topSlot}</View> : null}

        <TextInput
          accessibilityLabel={placeholder}
          value={value}
          onChangeText={onChangeText}
          placeholder={voiceListening ? "正在聆听，请说话…" : placeholder}
          placeholderTextColor={voiceListening ? theme.textSecondary : theme.textTertiary}
          multiline
          maxLength={4000}
          submitBehavior={submitOnEnter ? "submit" : "newline"}
          onSubmitEditing={() => {
            if (submitOnEnter && allowSend) onSend();
          }}
          editable={!disabled && !voiceListening}
          onFocus={() => {
            setFocused(true);
            onFocusInput?.();
          }}
          onBlur={() => setFocused(false)}
          style={[styles.composerInput, { color: theme.text }]}
        />

        {voiceListening ? (
          <View style={styles.composerToolbar}>
            <View style={styles.voiceStatus}>
              <StatusDot color={theme.red} pulse size={8} />
              <View style={styles.voiceWave} accessible={false}>
                {barMultipliers.map((mult, idx) => {
                  const h = Math.round(5 + (reducedMotion ? 0.5 : Math.max(0.12, voiceLevel)) * 13 * mult);
                  return (
                    <View
                      key={idx}
                      style={[
                        styles.voiceBar,
                        { height: h, backgroundColor: theme.red }
                      ]}
                    />
                  );
                })}
              </View>
              <Text style={[styles.voiceTimer, { color: theme.textSecondary }]}>
                {formatVoiceDuration(voiceElapsedSec)}
              </Text>
              <Text style={[styles.voiceHint, { color: theme.textTertiary }]} numberOfLines={1}>
                正在转文字
              </Text>
            </View>

            <View style={styles.composerRightActions}>
              {onCancelVoice ? (
                <PressableScale
                  hitSlop={4}
                  accessibilityLabel="取消语音输入"
                  onPress={onCancelVoice}
                  scaleTo={pressScale.strong}
                  style={[
                    styles.composerSecondaryBtn,
                    { backgroundColor: theme.bgHover }
                  ]}
                >
                  <X size={17} color={theme.textSecondary} strokeWidth={2.1} />
                </PressableScale>
              ) : null}
              <PressableScale
                hitSlop={4}
                accessibilityLabel="完成语音输入"
                onPress={onStopVoice ?? onPressVoice}
                scaleTo={pressScale.strong}
                haptic={Haptics.ImpactFeedbackStyle.Light}
                style={[styles.composerPrimaryBtn, { backgroundColor: theme.red }]}
              >
                <Check size={17} color="#ffffff" strokeWidth={2.5} />
              </PressableScale>
            </View>
          </View>
        ) : (
          <View style={styles.composerToolbar}>
            <View style={styles.composerLeftSlot}>{leftSlot}</View>

            <View style={styles.composerRightActions}>
              {onPressPlus ? (
                <PressableScale
                  hitSlop={4}
                  disabled={disabled}
                  accessibilityState={{ expanded: plusActive, disabled }}
                  accessibilityLabel={plusActive ? "收起附件面板" : "添加拍照、相册或文件"}
                  onPress={onPressPlus}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[styles.composerSecondaryBtn, plusActive && { backgroundColor: theme.bgHover }, disabled && styles.disabled]}
                >
                  {plusActive ? (
                    <X size={16} color={theme.text} strokeWidth={2.2} />
                  ) : (
                    <Plus size={19} color={theme.text} strokeWidth={2} />
                  )}
                </PressableScale>
              ) : null}

              {streaming && submitOnEnter && allowSend ? (
                <PressableScale
                  accessibilityLabel="加入等待队列"
                  onPress={onSend}
                  hitSlop={4}
                  style={[styles.composerSecondaryBtn, { backgroundColor: theme.bgHover }]}
                >
                  <ArrowUp size={18} color={theme.text} strokeWidth={2.4} />
                </PressableScale>
              ) : null}
              {streaming && onStop ? (
                <PressableScale
                  hitSlop={4}
                  accessibilityLabel="停止生成"
                  onPress={onStop}
                  scaleTo={pressScale.strong}
                  style={[styles.composerPrimaryBtn, { backgroundColor: theme.accent }]}
                >
                  <Square size={12} color={theme.accentContrast} fill={theme.accentContrast} strokeWidth={2} />
                </PressableScale>
              ) : hasDraft || allowSend || !onPressVoice ? (
                <PressableScale
                  hitSlop={4}
                  accessibilityLabel="发送"
                  disabled={!allowSend}
                  onPress={onSend}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[
                    styles.composerPrimaryBtn,
                    { backgroundColor: theme.accent, opacity: allowSend ? 1 : 0.28 }
                  ]}
                >
                  <ArrowUp size={18} color={theme.accentContrast} strokeWidth={2.4} />
                </PressableScale>
              ) : (
                <PressableScale
                  hitSlop={4}
                  accessibilityLabel="语音转文字"
                  disabled={disabled}
                  onPress={onPressVoice}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[
                    styles.composerPrimaryBtn,
                    { backgroundColor: theme.accent, opacity: disabled ? 0.4 : 1 }
                  ]}
                >
                  <AudioLines size={17} color={theme.accentContrast} strokeWidth={2.2} />
                </PressableScale>
              )}
            </View>
          </View>
        )}
      </View>
      {bottomSlot}
      {footnote && !bottomSlot ? (
        <Text style={[styles.composerFootnote, { color: theme.textTertiary }]}>{footnote}</Text>
      ) : null}
    </View>
  );
}

/** 内联附件工具条：避免 Modal 正在退场时 iOS 无法打开相机或文件选择器。 */
export function ComposerAttachTray({
  onCamera,
  onLibrary,
  onFile
}: {
  onCamera: () => void;
  onLibrary: () => void;
  onFile: () => void;
}) {
  const { theme } = useTheme();
  const items = [
    { key: "camera", label: "拍照", icon: Camera, onPress: onCamera },
    { key: "library", label: "相册", icon: ImageIcon, onPress: onLibrary },
    { key: "file", label: "文件", icon: Paperclip, onPress: onFile }
  ] as const;

  return (
    <Appear offset={6} style={styles.attachTray}>
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <PressableScale
            key={item.key}
            accessibilityLabel={item.label}
            containerStyle={styles.flex}
            onPress={item.onPress}
            scaleTo={pressScale.strong}
            haptic={Haptics.ImpactFeedbackStyle.Light}
            style={(pressed) => [styles.attachTile, pressed && { backgroundColor: theme.bgHover }]}
          >
            <Icon size={20} color={theme.text} strokeWidth={1.75} />
            <Text style={[styles.attachTileLabel, { color: theme.text }]}>{item.label}</Text>
          </PressableScale>
        );
      })}
    </Appear>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  disabled: { opacity: 0.4 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.s,
    paddingVertical: spacing.xs,
    minHeight: 52,
    gap: spacing.s
  },
  topSideLeft: { minWidth: 42, flexDirection: "row", alignItems: "center" },
  topSideRight: { minWidth: 42, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" },
  topCenter: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center"
  },
  topTitle: {
    textAlign: "center",
    ...typeScale.headline,
    fontWeight: "600"
  },
  topSubtitle: {
    ...typeScale.caption,
    fontWeight: "400",
    marginTop: 1
  },
  circleBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  pillGroup: { flexDirection: "row", alignItems: "center" },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: 14,
    paddingHorizontal: 2
  },
  rowLead: {
    width: 24,
    alignItems: "center",
    justifyContent: "center"
  },
  rowDotWrap: {
    width: 14,
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 2
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 3
  },
  rowTitle: {
    ...typeScale.body,
    fontWeight: "500"
  },
  rowSub: {
    ...typeScale.footnote,
    lineHeight: 18
  },
  rowTime: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  sectionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: spacing.l,
    marginBottom: spacing.xs
  },
  sectionText: {
    flexShrink: 1,
    marginRight: spacing.s,
    ...typeScale.footnote,
    fontWeight: "500"
  },
  sectionActionTarget: {
    minHeight: 44,
    minWidth: 44,
    alignItems: "flex-end",
    justifyContent: "center"
  },
  sectionAction: {
    ...typeScale.footnote,
    fontWeight: "600"
  },
  chips: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.s,
    marginVertical: spacing.xs
  },
  chipsHorizontal: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingVertical: spacing.xs
  },
  chip: {
    minHeight: 36,
    flexDirection: "row",
    gap: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    alignItems: "center",
    justifyContent: "center"
  },
  chipText: {
    ...typeScale.footnote,
    fontWeight: "500"
  },
  chipCount: {
    ...typeScale.caption,
    fontVariant: ["tabular-nums"]
  },
  composerWrap: {
    paddingHorizontal: spacing.m,
    paddingTop: spacing.xs,
    paddingBottom: spacing.s,
    gap: spacing.xs
  },
  composerCard: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingTop: spacing.s + 2,
    paddingBottom: spacing.s,
    gap: spacing.s
  },
  composerTopSlot: {
    paddingBottom: 2
  },
  composerInput: {
    maxHeight: 132,
    minHeight: 38,
    fontSize: 16,
    lineHeight: 23,
    paddingTop: 2,
    paddingBottom: 2,
    paddingHorizontal: 2,
    textAlignVertical: "top"
  },
  composerToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s,
    minHeight: 34
  },
  composerLeftSlot: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0
  },
  composerRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  composerSecondaryBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  composerPrimaryBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  voiceStatus: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0
  },
  voiceWave: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 20
  },
  voiceBar: {
    width: 3,
    borderRadius: 2
  },
  voiceTimer: {
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  voiceHint: {
    ...typeScale.footnote,
    flexShrink: 1
  },
  composerFootnote: {
    ...typeScale.caption,
    fontWeight: "400",
    textAlign: "center",
    paddingTop: 2
  },
  attachTray: {
    flexDirection: "row",
    gap: spacing.m,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs
  },
  attachTile: {
    minHeight: 54,
    flexDirection: "row",
    flexWrap: "wrap",
    borderRadius: radius.m,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.s
  },
  attachTileLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500"
  }
});
