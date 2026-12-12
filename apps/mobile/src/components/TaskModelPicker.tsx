import { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, ChevronDown, Cpu } from "lucide-react-native";
import { IconTile, Pill, PressableScale, Sheet } from "@/components/ui";
import type { TaskModelOption } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

/**
 * 任务模型选择器：value = null 表示「跟随桌面端默认」。
 * 数据来自桌面端 models.snapshot.taskModels（id 直接作为 modelChoice.modelId）。
 */
export function TaskModelPicker({
  models,
  value,
  onChange,
  title = "任务模型"
}: {
  models: TaskModelOption[];
  value: string | null;
  onChange: (modelId: string | null) => void;
  title?: string;
}) {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);
  const selected = models.find((model) => model.id === value) ?? null;

  const choose = (modelId: string | null) => {
    onChange(modelId);
    setOpen(false);
  };

  return (
    <>
      <PressableScale
        accessibilityLabel="选择任务模型"
        onPress={() => setOpen(true)}
        style={(pressed) => [
          styles.button,
          { backgroundColor: pressed ? theme.bgHover : theme.bg, borderColor: theme.borderStrong }
        ]}
      >
        <Cpu size={16} color={theme.textSecondary} strokeWidth={2} />
        <Text style={[styles.buttonText, { color: selected ? theme.text : theme.textSecondary }]} numberOfLines={1}>
          {selected ? selected.displayName : "跟随桌面端默认"}
        </Text>
        <ChevronDown size={16} color={theme.textSecondary} strokeWidth={2} />
      </PressableScale>

      <Sheet visible={open} onClose={() => setOpen(false)} title={title}>
        <ScrollView contentContainerStyle={styles.list}>
          <PressableScale
            accessibilityLabel="跟随桌面端默认"
            onPress={() => choose(null)}
            scaleTo={pressScale.subtle}
            style={(pressed) => [
              styles.row,
              {
                backgroundColor: value === null ? theme.accentSoft : pressed ? theme.bgHover : "transparent",
                borderColor: value === null ? theme.borderStrong : theme.border
              }
            ]}
          >
            <IconTile icon={Cpu} tone={value === null ? "blue" : "neutral"} size={34} />
            <View style={styles.flex}>
              <Text style={[styles.name, { color: theme.text }]}>跟随桌面端默认</Text>
              <Text style={[styles.meta, { color: theme.textTertiary }]}>
                不指定模型，由桌面端按当前配置自动路由
              </Text>
            </View>
            {value === null ? <Check size={18} color={theme.text} strokeWidth={2.4} /> : null}
          </PressableScale>

          {models.map((model) => {
            const active = model.id === value;
            return (
              <PressableScale
                key={model.id}
                accessibilityLabel={model.displayName}
                disabled={!model.available}
                onPress={() => choose(model.id)}
                scaleTo={pressScale.subtle}
                style={(pressed) => [
                  styles.row,
                  {
                    backgroundColor: active ? theme.accentSoft : pressed ? theme.bgHover : "transparent",
                    borderColor: active ? theme.borderStrong : theme.border,
                    opacity: model.available ? 1 : 0.45
                  }
                ]}
              >
                <IconTile icon={Cpu} tone={active ? "blue" : "neutral"} size={34} />
                <View style={styles.flex}>
                  <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>
                    {model.displayName}
                  </Text>
                  <Text style={[styles.meta, { color: theme.textTertiary }]} numberOfLines={1}>
                    {model.available
                      ? model.source === "official"
                        ? "官方云通道"
                        : "自带 Key"
                      : model.unavailableReason ?? "暂不可用"}
                  </Text>
                </View>
                {!model.available ? <Pill label="不可用" tone="neutral" /> : null}
                {active ? <Check size={18} color={theme.text} strokeWidth={2.4} /> : null}
              </PressableScale>
            );
          })}

          {models.length === 0 ? (
            <Text style={[styles.empty, { color: theme.textTertiary }]}>
              桌面端还没有可供任务使用的模型，可先跟随自动。
            </Text>
          ) : null}
        </ScrollView>
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    height: 46,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m
  },
  buttonText: { flex: 1, fontSize: 15 },
  list: { paddingHorizontal: spacing.l, paddingVertical: spacing.s, gap: spacing.s },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  name: { ...typeScale.body, fontWeight: "600" },
  meta: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  empty: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl }
});
