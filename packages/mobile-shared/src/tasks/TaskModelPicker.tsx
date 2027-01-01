import { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, ChevronDown, ChevronUp, Monitor } from "lucide-react-native";
import { ModelIcon } from "@/components/ModelIcon";
import { Appear, PressableScale } from "@/components/ui";
import type { TaskModelOption } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

/** Inline disclosure works both on a page and inside NewTaskSheet, without modal stacking. */
export function TaskModelPicker({
  models, value, onChange, title = "任务模型", disabled = false, compact = false
}: {
  models: TaskModelOption[];
  value: string | null;
  onChange: (modelId: string | null) => void;
  title?: string;
  disabled?: boolean;
  /** 紧凑样式：用于输入框内，触发器收成一行小 chip，把宽度和高度让给输入区。 */
  compact?: boolean;
}) {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);
  const selected = models.find((model) => model.id === value);
  const buttonText = selected?.displayName || (value ? "模型不可用，请重选" : "跟随桌面端默认");
  const choose = (modelId: string | null) => {
    onChange(modelId);
    setOpen(false);
  };
  return (
    <View style={compact ? styles.compactWrap : undefined}>
      <PressableScale
        accessibilityLabel={`${title}：${buttonText}`}
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={() => setOpen(!open)}
        containerStyle={compact ? styles.compactContainer : undefined}
        style={compact
          ? [styles.compactRow, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]
          : styles.row}
      >
        {selected ? (
          <ModelIcon
            id={selected.logicalModelId || selected.id}
            actualModelName={selected.actualModelName}
            displayName={selected.displayName}
            source={selected.source}
            size={compact ? 14 : 18}
          />
        ) : (
          <Monitor size={compact ? 14 : 18} color={theme.textSecondary} strokeWidth={1.8} />
        )}
        <Text
          style={compact ? [styles.compactName, { color: theme.text }] : [styles.name, { color: theme.text }]}
          numberOfLines={1}
        >
          {buttonText}
        </Text>
        {open
          ? <ChevronUp size={compact ? 13 : 16} color={theme.textSecondary} />
          : <ChevronDown size={compact ? 13 : 16} color={theme.textSecondary} />}
      </PressableScale>
      {open ? (
        <Appear offset={4}>
          <ScrollView
            style={[styles.list, { backgroundColor: theme.bgSubtle }, compact && styles.compactList]}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            {[null, ...models].map((model) => {
              const id = model?.id ?? null;
              const label = model?.displayName || model?.id || "跟随桌面端默认";
              const active = value === id;
              const unavailable = Boolean(model && !model.available);
              const reason = model?.unavailableReason || "暂不可用";
              return (
                <PressableScale
                  key={id ?? "desktop:auto"}
                  accessibilityRole="radio"
                  accessibilityLabel={unavailable ? `${label}，${reason}` : label}
                  accessibilityState={{ checked: active, disabled: unavailable || disabled }}
                  disabled={unavailable || disabled}
                  onPress={() => choose(id)}
                  scaleTo={pressScale.subtle}
                  style={(pressed) => [styles.row, styles.option, active && { backgroundColor: theme.accentSoft }, pressed && { backgroundColor: theme.bgHover }, unavailable && styles.disabled]}
                >
                  {model ? (
                    <ModelIcon
                      id={model.logicalModelId || model.id}
                      actualModelName={model.actualModelName}
                      displayName={model.displayName}
                      source={model.source}
                      size={17}
                    />
                  ) : (
                    <Monitor size={17} color={theme.textSecondary} strokeWidth={1.8} />
                  )}
                  <View style={styles.flex}>
                    <Text style={[styles.modelName, { color: theme.text, fontWeight: active ? "600" : "400" }]}>{label}</Text>
                    {unavailable ? <Text style={[styles.caption, { color: theme.textSecondary }]}>{reason}</Text> : null}
                  </View>
                  {active ? <Check size={18} color={theme.text} strokeWidth={2.3} /> : null}
                </PressableScale>
              );
            })}
          </ScrollView>
        </Appear>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: spacing.m, minHeight: 48, paddingVertical: spacing.s },
  compactWrap: { alignSelf: "flex-start", maxWidth: "100%" },
  compactContainer: { maxWidth: "100%" },
  compactRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 32,
    maxWidth: "100%",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth
  },
  compactName: { ...typeScale.footnote, fontWeight: "500", flexShrink: 1 },
  compactList: { maxHeight: 196, marginTop: spacing.s, minWidth: 200, maxWidth: 280 },
  list: { maxHeight: 228, borderRadius: 16, padding: 4 },
  option: { paddingHorizontal: 8, borderRadius: 12 },
  name: { ...typeScale.callout, fontWeight: "500", flex: 1 },
  modelName: { ...typeScale.callout },
  flex: { flex: 1 },
  disabled: { opacity: 0.65 },
  caption: { ...typeScale.caption }
});
