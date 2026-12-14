import * as Haptics from "expo-haptics";
import { useState, type ReactNode } from "react";
import { StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { ArrowUp, AudioLines, Camera, Check, ChevronLeft, ChevronRight, Image as ImageIcon, Paperclip, Plus, Square, X } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, shadow, spacing, typeScale } from "../theme/tokens";
import { PressableScale, StatusDot, type IconComponent } from "./ui";

/** ChatGPT iOS 风格悬浮圆形图标按钮 */
export function CircleButton({
  icon: Icon,
  label,
  onPress,
  disabled,
  flat = false
}: {
  icon: IconComponent;
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  /** 放入 PillGroup 内部时去掉自身外框与阴影 */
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
        flat ? styles.pillInnerBtn : styles.circleBtn,
        !flat && shadow("card", theme),
        !flat && {
          backgroundColor: pressed ? theme.bgSubtle : theme.bgElevated,
          borderColor: theme.border
        },
        flat && pressed ? { backgroundColor: theme.bgSubtle } : null,
        disabled ? styles.disabled : null
      ]}
    >
      <Icon size={19} color={theme.text} strokeWidth={1.9} />
    </PressableScale>
  );
}

/** 右上角胶囊组合按钮（例如「新建 | 更多」） */
export function PillGroup({ children }: { children: ReactNode[] }) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.pillGroup,
        shadow("card", theme),
        { backgroundColor: theme.bgElevated, borderColor: theme.border }
      ]}
    >
      {children.map((child, index) => (
        <View key={index} style={styles.pillGroupItem}>
          {index > 0 ? <View style={[styles.pillDivider, { backgroundColor: theme.border }]} /> : null}
          {child}
        </View>
      ))}
    </View>
  );
}

/** 极简顶部导航栏：左侧圆形按钮 + 可选居中标题 + 右侧胶囊/圆形按钮 */
export function TopBar({
  left,
  title,
  right,
  onBack
}: {
  left?: ReactNode;
  title?: string;
  right?: ReactNode;
  onBack?: () => void;
}) {
  const { theme } = useTheme();
  return (
    <View style={styles.topBar}>
      <View style={styles.topSideLeft}>
        {onBack ? <CircleButton icon={ChevronLeft} label="返回" onPress={onBack} /> : left}
      </View>
      {title ? (
        <Text style={[styles.topTitle, { color: theme.text }]} numberOfLines={1}>
          {title}
        </Text>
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
  hideBorder = false,
  accessibilityLabel,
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
  children?: ReactNode;
}) {
  const { theme } = useTheme();
  const inner = (pressed: boolean) => (
    <View
      style={[
        styles.listRow,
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
          <Text style={[styles.rowSub, { color: theme.textTertiary }]} numberOfLines={2}>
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
      accessibilityLabel={accessibilityLabel ?? title}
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
  onAction,
  style
}: {
  children: string;
  actionLabel?: string;
  onAction?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const { theme } = useTheme();
  return (
    <View style={[styles.sectionRow, style]}>
      <Text style={[styles.sectionText, { color: theme.textSecondary }]}>{children}</Text>
      {actionLabel && onAction ? (
        <PressableScale onPress={onAction} scaleTo={pressScale.subtle}>
          <Text style={[styles.sectionAction, { color: theme.blue }]}>{actionLabel}</Text>
        </PressableScale>
      ) : null}
    </View>
  );
}

/** 胶囊筛选标签组（全部 / 进行中 / 已结束 / 外观等） */
export function FilterChips<T extends string>({
  options,
  value,
  onChange
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
}) {
  const { theme } = useTheme();
  return (
    <View style={styles.chips}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <PressableScale
            key={option.value}
            accessibilityLabel={option.label}
            accessibilityState={{ selected: active }}
            onPress={() => {
              void Haptics.selectionAsync();
              onChange(option.value);
            }}
            scaleTo={pressScale.subtle}
            style={[
              styles.chip,
              {
                backgroundColor: active ? theme.accent : theme.bg,
                borderColor: active ? theme.accent : theme.borderStrong
              }
            ]}
          >
            <Text style={[styles.chipText, { color: active ? theme.accentContrast : theme.text }]}>
              {option.label}
            </Text>
          </PressableScale>
        );
      })}
    </View>
  );
}

function formatVoiceDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${rem < 10 ? "0" : ""}${rem}`;
}

/** DeepSeek 风格底部一体化输入卡片（上方全宽输入框 + 底部左侧模式胶囊 + 底部右侧 + 与单一语音/发送/停止按钮） */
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
  const hasDraft = Boolean(value.trim());
  const allowSend = canSend ?? (hasDraft && !disabled);

  const barMultipliers = [0.45, 0.85, 1, 0.72, 0.5];

  return (
    <View style={[styles.composerWrap, { backgroundColor: theme.bg }]}>
      <View
        style={[
          styles.composerCard,
          shadow("card", theme),
          {
            backgroundColor: theme.mode === "dark" ? theme.bgSubtle : theme.bgElevated,
            borderColor: voiceListening
              ? theme.red
              : focused
                ? theme.borderStrong
                : theme.border
          }
        ]}
      >
        {topSlot ? <View style={styles.composerTopSlot}>{topSlot}</View> : null}

        <TextInput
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
              <View style={styles.voiceWave}>
                {barMultipliers.map((mult, idx) => {
                  const h = Math.round(5 + Math.max(0.12, voiceLevel) * 13 * mult);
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
                  accessibilityLabel={plusActive ? "收起附件面板" : "添加拍照、相册或文件"}
                  onPress={onPressPlus}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[
                    styles.composerSecondaryBtn,
                    plusActive
                      ? {
                          backgroundColor: "transparent",
                          borderWidth: 1.5,
                          borderColor: theme.text
                        }
                      : {
                          backgroundColor: theme.mode === "dark" ? theme.bgHover : theme.bgSubtle
                        }
                  ]}
                >
                  {plusActive ? (
                    <X size={16} color={theme.text} strokeWidth={2.2} />
                  ) : (
                    <Plus size={19} color={theme.text} strokeWidth={2} />
                  )}
                </PressableScale>
              ) : null}

              {streaming ? (
                <PressableScale
                  accessibilityLabel="停止生成"
                  onPress={onStop}
                  scaleTo={pressScale.strong}
                  style={[styles.composerPrimaryBtn, { backgroundColor: theme.accent }]}
                >
                  <Square size={12} color={theme.accentContrast} fill={theme.accentContrast} strokeWidth={2} />
                </PressableScale>
              ) : hasDraft || allowSend || !onPressVoice ? (
                <PressableScale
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
                  accessibilityLabel="语音转文字"
                  onPress={onPressVoice}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[
                    styles.composerPrimaryBtn,
                    { backgroundColor: "#0a84ff" }
                  ]}
                >
                  <AudioLines size={17} color="#ffffff" strokeWidth={2.2} />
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

/** DeepSeek 风格点击 + 号后在输入框下方展开的三卡片附件面板（仅拍照、相册、文件） */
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
    <View style={styles.attachTray}>
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <PressableScale
            key={item.key}
            accessibilityLabel={item.label}
            onPress={item.onPress}
            scaleTo={pressScale.strong}
            haptic={Haptics.ImpactFeedbackStyle.Light}
            style={[
              styles.attachTile,
              {
                backgroundColor: theme.bgSubtle
              }
            ]}
          >
            <Icon size={24} color={theme.text} strokeWidth={1.75} />
            <Text style={[styles.attachTileLabel, { color: theme.text }]}>{item.label}</Text>
          </PressableScale>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  disabled: { opacity: 0.4 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.s,
    minHeight: 54,
    gap: spacing.s
  },
  topSideLeft: { minWidth: 42, flexDirection: "row", alignItems: "center" },
  topSideRight: { minWidth: 42, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" },
  topTitle: {
    flex: 1,
    textAlign: "center",
    ...typeScale.headline,
    fontWeight: "600"
  },
  circleBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  pillGroup: {
    flexDirection: "row",
    alignItems: "center",
    height: 40,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 2,
    overflow: "hidden"
  },
  pillGroupItem: {
    flexDirection: "row",
    alignItems: "center"
  },
  pillInnerBtn: {
    width: 40,
    height: 36,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  pillDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18
  },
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
    ...typeScale.footnote,
    fontWeight: "500"
  },
  sectionAction: {
    ...typeScale.footnote,
    fontWeight: "600"
  },
  chips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.s,
    marginVertical: spacing.xs
  },
  chip: {
    height: 36,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 4,
    alignItems: "center",
    justifyContent: "center"
  },
  chipText: {
    ...typeScale.callout,
    fontWeight: "500"
  },
  composerWrap: {
    paddingHorizontal: spacing.l,
    paddingTop: spacing.xs,
    paddingBottom: spacing.s,
    gap: spacing.xs
  },
  composerCard: {
    borderRadius: 22,
    borderWidth: 1,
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
    fontSize: 15,
    lineHeight: 22,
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
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  composerPrimaryBtn: {
    width: 34,
    height: 34,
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
    paddingTop: spacing.m,
    paddingBottom: spacing.xs
  },
  attachTile: {
    flex: 1,
    height: 92,
    borderRadius: 18,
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
