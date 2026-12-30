import * as Haptics from "expo-haptics";
import { useState, type ReactNode, type Ref, type ComponentRef } from "react";
import { Platform, useWindowDimensions, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { ArrowUp, Camera, Check, ArrowLeft, ChevronLeft, ChevronRight, Image as ImageIcon, Paperclip, Plus, Square, X } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, shadow, spacing, typeScale } from "../theme/tokens";
import { Send, SoundWave, Inbox } from "./OciraIcons";
import { Appear, Button, Sheet, PressableScale, StatusDot, useReducedMotion, type IconComponent } from "./ui";

const ios = Platform.OS === "ios";

/** 图标按钮共享 44pt 点击区域，按压时才亮起。 */
export function CircleButton({
  icon: Icon,
  label,
  onPress,
  disabled,
  flat
}: {
  icon: IconComponent;
  label: string;
  onPress?: () => void;
  disabled?: boolean;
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
        { backgroundColor: pressed ? theme.bgHover : flat || ios ? "transparent" : theme.bgSubtle },
        disabled ? styles.disabled : null
      ]}
    >
      <Icon size={21} color={theme.text} strokeWidth={1.9} />
    </PressableScale>
  );
}

/** Shared first-level navigation. Secondary pages keep their own back button. */
export function PageHeader({ title, onMenu, right, children }: {
  title: string; onMenu: () => void; right?: ReactNode; children?: ReactNode;
}) {
  const { theme } = useTheme();
  if (ios) return (
    <View style={styles.largeHeader}>
      <Text accessibilityRole="header" style={[styles.largeTitle, { color: theme.text }]}>{title}</Text>
      <View style={styles.headerContext}>{children}</View>
      <CircleButton icon={Inbox} label="打开历史与菜单" onPress={onMenu} />
      {right}
    </View>
  );
  return (
    <View style={styles.pageHeader}>
      <CircleButton flat icon={Inbox} label="打开历史与菜单" onPress={onMenu} />
      <Text accessibilityRole="header" style={[typeScale.title, { color: theme.text }]}>{title}</Text>
      <View style={styles.headerContext}>{children}</View>
      {right}
    </View>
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
        {onBack ? <CircleButton flat={!ios} icon={ios ? ChevronLeft : ArrowLeft} label="返回" onPress={onBack} /> : left}
      </View>
      {titleNode ? (
        <View style={[styles.topCenter, onBack && !ios && styles.detailTitle]}>{titleNode}</View>
      ) : title ? (
        <View style={[styles.topCenter, onBack && !ios && styles.detailTitle]}>
          <Text accessibilityRole="header" style={[styles.topTitle, onBack && !ios && styles.detailText, { color: theme.text }]} numberOfLines={1}>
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
  lead,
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
  /** Transparent custom leading element (e.g. official model icon with no background tile). */
  lead?: ReactNode;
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
        pressed || selected ? { backgroundColor: selected ? theme.accentSoft : theme.bgSubtle, borderRadius: radius.m } : null,
        selected && { paddingHorizontal: 10 }
      ]}
    >
      {lead ? (
        <View style={[styles.rowLead, { backgroundColor: "transparent", width: 24 }]}>
          {lead}
        </View>
      ) : Icon ? (
        <View style={[styles.rowLead, { backgroundColor: ios ? "transparent" : destructive ? theme.redBg : selected ? theme.bgElevated : theme.accentSoft, ...(ios && {width: 24}) }]}>
          <Icon size={20} color={destructive ? theme.red : iconColor ?? theme.accent} strokeWidth={1.8} />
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
  inputRef,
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
  inputRef?: Ref<ComponentRef<typeof TextInput>>;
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
  const [inputHeight, setInputHeight] = useState(0);
  const { height: screenHeight } = useWindowDimensions();
  const maxDraftHeight = screenHeight < 500 ? 46 : ios && topSlot && screenHeight < 640 ? 56 : screenHeight < 740 ? 90 : 132;
  const reducedMotion = useReducedMotion();
  const hasDraft = Boolean(value.trim());
  const allowSend = !disabled && !voiceListening && (canSend ?? hasDraft);

  const compact = ios && !leftSlot && !voiceListening;
  const barMultipliers = [0.45, 0.85, 1, 0.72, 0.5];
  // Scroll tall attachments independently. The task editor keeps its actions
  // beside the draft when an attachment or approval arrives on a small phone.
  const accessories = topSlot && ios ? (
    <ScrollView style={styles.composerAccessories} contentContainerStyle={styles.composerTopSlot}
      keyboardShouldPersistTaps="handled" alwaysBounceVertical={false}>
      {topSlot}
    </ScrollView>
  ) : topSlot ? <View style={styles.composerTopSlot}>{topSlot}</View> : null;

  return (
    <View style={[styles.composerWrap, { backgroundColor: theme.bg }]}>
      {compact && accessories}
      <View
        style={[
          styles.composerCard,
          ios && { borderRadius: 24, borderCurve: "continuous", borderWidth: 1 },
          compact && styles.compactComposer,
          shadow("card", theme),
          {
            backgroundColor: ios ? theme.bg : theme.bgElevated,
            borderColor: voiceListening ? theme.red : focused ? theme.accent : theme.borderStrong
          }
        ]}
      >
        {!compact && accessories}

        {compact && onPressPlus && <CircleButton flat icon={Plus} label="添加附件与选项" disabled={disabled} onPress={onPressPlus} />}
        <TextInput
          ref={inputRef}
          accessibilityLabel={placeholder}
          selectionColor={theme.accent}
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
          scrollEnabled={!ios || !!topSlot || inputHeight >= maxDraftHeight}
          onContentSizeChange={ios ? e => setInputHeight(Math.ceil(e.nativeEvent.contentSize.height)) : undefined}
          style={[styles.composerInput, ios && inputHeight > 0 && { height: value ? Math.min(maxDraftHeight, inputHeight) : 33 }, compact && { flex: 1, minHeight: 44, paddingTop: 10, paddingBottom: 10, paddingHorizontal: 0 }, { color: theme.text }]}
        />

        {voiceListening && ios ? null : voiceListening ? (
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
            {!compact && <View style={styles.composerLeftSlot}>{leftSlot}</View>}

            <View style={styles.composerRightActions}>
              {onPressPlus && !compact ? (
                <PressableScale
                  hitSlop={4}
                  disabled={disabled}
                  accessibilityState={{ expanded: plusActive, disabled }}
                  accessibilityLabel={plusActive ? "收起附件面板" : "添加拍照、相册或文件"}
                  onPress={onPressPlus}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  style={[styles.composerSecondaryBtn, { backgroundColor: plusActive ? theme.accentSoft : theme.bgSubtle }, disabled && styles.disabled]}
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
                  {ios ? <ArrowUp size={23} color={theme.accentContrast} strokeWidth={2.6} />
                    : <Send size={21} color={theme.accentContrast} strokeWidth={2} />}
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
                  <SoundWave size={21} color={theme.accentContrast} strokeWidth={2.2} />
                </PressableScale>
              )}
            </View>
          </View>
        )}
      </View>
      {ios && (onStopVoice || onCancelVoice) && (
          <Sheet visible={voiceListening} title="语音输入" art="chat" onClose={onCancelVoice ?? onStopVoice ?? (() => undefined)}>
            <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 22, gap: 20 }}>
              <View style={{ flexDirection: "row", gap: 5, height: 64, alignItems: "center", justifyContent: "center" }} accessible={false}>
                {barMultipliers.map((mult, index) => <View key={index} style={{ width: 5, borderRadius: 3,
                  backgroundColor: theme.text, height: 9 + (reducedMotion ? .6 : Math.max(.16, voiceLevel)) * 48 * mult }} />)}
              </View>
              <Text style={{ color: theme.text, fontSize: 17, textAlign: "center" }}>正在听…  {formatVoiceDuration(voiceElapsedSec)}</Text>
              {!!value && <Text numberOfLines={4} style={{ fontSize: 16, lineHeight: 23, color: theme.textSecondary }}>{value}</Text>}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                {!!onCancelVoice && <Button label="取消" variant="secondary" onPress={onCancelVoice} />}
                <View style={{ flex: 1 }}><Button label="完成" onPress={onStopVoice ?? onPressVoice ?? (() => undefined)} /></View>
              </View>
            </ScrollView>
          </Sheet>
      )}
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
            style={(pressed) => [styles.attachTile, { backgroundColor: pressed ? theme.bgHover :
              item.key === "file" ? theme.amberBg : item.key === "camera" ? theme.accentSoft : theme.greenBg }]}
          >
            <Appear offset={8} delay={item.key === "camera" ? 0 : item.key === "library" ? 35 : 70}>
              <Icon size={23} color={item.key === "file" ? theme.amber : item.key === "camera" ? theme.accent : theme.green} strokeWidth={1.85} />
            </Appear>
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
  largeHeader: { minHeight: 66, flexDirection: "row", gap: 8, alignItems: "center", paddingHorizontal: 17, paddingVertical: 8 },
  largeTitle: { fontSize: 31, fontWeight: "700", letterSpacing: -.85 },
  pageHeader: {
    minHeight: 64, flexDirection: "row", alignItems: "center", gap: spacing.s,
    paddingLeft: spacing.s, paddingRight: spacing.l, paddingVertical: spacing.s
  },
  headerContext: { flex: 1, minWidth: 0, alignItems: "flex-start" },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.s,
    paddingVertical: spacing.xs,
    minHeight: ios ? 56 : 60,
    gap: spacing.s
  },
  topSideLeft: { minWidth: 44, flexDirection: "row", alignItems: "center" },
  topSideRight: { minWidth: 44, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" },
  topCenter: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center"
  },
  detailTitle: { alignItems: "stretch" },
  detailText: { textAlign: "left", fontSize: 19, lineHeight: 25, fontWeight: "700" },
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
    paddingVertical: 12,
    paddingHorizontal: 2
  },
  rowLead: {
    width: 36, height: 36, borderRadius: 12,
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
    maxWidth: "42%",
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
    ...typeScale.callout,
    fontWeight: "600"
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
    minHeight: 40,
    flexDirection: "row",
    gap: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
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
    flexShrink: ios ? 1 : 0,
    maxWidth: 750, width: "100%", alignSelf: "center",
    paddingHorizontal: spacing.m,
    paddingTop: spacing.xs,
    paddingBottom: spacing.s,
    gap: spacing.xs
  },
  composerCard: {
    flexShrink: ios ? 1 : 0,
    borderRadius: radius.xl,
    borderWidth: 1,
    paddingHorizontal: spacing.m,
    paddingTop: 13,
    paddingBottom: spacing.s,
    gap: spacing.s
  },
  compactComposer: {
    flexDirection: "row", alignItems: "flex-end", flexShrink: 0, paddingHorizontal: 5, paddingTop: 5, paddingBottom: 5, gap: 4, borderRadius: 28
  },
  composerAccessories: {
    flexGrow: 0, flexShrink: 1, maxHeight: 144
  },
  composerTopSlot: {
    paddingBottom: 2
  },
  composerInput: {
    flexShrink: ios ? 1 : 0,
    maxHeight: 132,
    minHeight: ios ? 33 : 38,
    fontSize: ios ? 17 : 16,
    lineHeight: 23,
    paddingTop: 2,
    paddingBottom: 2,
    paddingHorizontal: 4,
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
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  composerPrimaryBtn: {
    width: ios ? 44 : 40,
    height: ios ? 44 : 40,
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
    minHeight: 74,
    flexDirection: "column",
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
