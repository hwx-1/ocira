import { useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, ChevronRight, CircleDashed } from "lucide-react-native";
import type { MobileDecisionGateView } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";
import { Appear, PressableScale, Sheet } from "../components/ui";

export function GroupDecision({ gates, busy, online, canDecide, error, resolve }: {
  gates: MobileDecisionGateView[];
  busy: boolean;
  online: boolean;
  canDecide: boolean;
  error: string | null;
  resolve: (id: string, status: "resolved" | "rejected", option?: string) => Promise<void>;
}) {
  const { theme } = useTheme();
  const [openId, setOpenId] = useState<string>();
  const [choice, setChoice] = useState<string>();
  const gate = gates.find(item => item.id === openId) ?? gates[0];
  if (!gate) return null;
  const open = (id?: string) => { setOpenId(id); setChoice(undefined); };
  const selected = gate.options.find(option => option.key === choice);
  const blocked = busy || !online || !canDecide;
  return <>
    <Appear offset={5}>
      <PressableScale onPress={() => open(gate.id)} accessibilityLabel={`查看 ${gates.length} 项待确认方案`}
        style={[styles.banner, { backgroundColor: theme.accentSoft }]}>
        <CircleDashed size={17} color={theme.accent} />
        <Text style={[styles.summary, { color: theme.accent }]} numberOfLines={1}>
          {gates.length > 1 ? gates.length + " 项待确认" : "等待确认"} · {gate.question}
        </Text>
        <ChevronRight size={15} color={theme.accent} />
      </PressableScale>
    </Appear>
    <Sheet art="review" visible={openId === gate.id} onClose={() => open()} title="确认方案" dismissible={!busy}>
      <ScrollView contentContainerStyle={styles.body}>
        {gates.length > 1 && <ScrollView horizontal contentContainerStyle={styles.pager}>
          {gates.map((item, index) => <PressableScale key={item.id} disabled={busy}
            accessibilityState={{ selected: gate.id === item.id }} onPress={() => open(item.id)}
            style={[styles.chip, { backgroundColor: item.id === gate.id ? theme.accentSoft : theme.bgSubtle }]}>
            <Text style={{ color: theme.text }}>方案 {index + 1}</Text>
          </PressableScale>)}
        </ScrollView>}
        <Text style={[styles.question, { color: theme.text }]}>{gate.question}</Text>
        {gate.options.map(option => {
          const checked = selected?.key === option.key;
          return <PressableScale key={option.key} disabled={blocked} accessibilityRole="radio"
            accessibilityState={{ checked }} onPress={() => setChoice(option.key)}
            style={[styles.option, { borderColor: checked ? theme.accent : theme.border,
              backgroundColor: checked ? theme.accentSoft : theme.bgElevated }]}>
            <Text style={[styles.key, { color: theme.accent }]}>{option.key}</Text>
            <View style={{flex: 1}}>
              <Text style={[typeScale.body, { color: theme.text }]}>{option.label}</Text>
              {option.description && <Text style={[styles.detail, { color: theme.textSecondary }]}>{option.description}</Text>}
            </View>
            {checked && <Check size={18} color={theme.accent} />}
          </PressableScale>;
        })}
        {(!online || error) && <Text accessibilityRole="alert" style={{color: theme.red}}>{online ? error : "桌面引擎已离线"}</Text>}
        {!canDecide ? <Text style={{ color: theme.textSecondary }}>仅可查看，请在电脑上处理此决策。</Text> :
        <View style={styles.footer}>
          <PressableScale disabled={blocked} onPress={() => void resolve(gate.id, "rejected")} style={styles.chip}>
            <Text style={{ color: theme.red }}>驳回</Text>
          </PressableScale>
          <PressableScale disabled={blocked || (gate.options.length > 0 && !selected)} containerStyle={{flex: 1}}
            onPress={() => void resolve(gate.id, "resolved", selected?.key)}
            style={[styles.chip, { backgroundColor: theme.accent, opacity: blocked || (gate.options.length > 0 && !selected) ? .5 : 1 }]}>
            {busy ? <ActivityIndicator color={theme.accentContrast} /> : <Text style={{color: theme.accentContrast}}>{selected ? "确认选择 " + selected.key : "确认继续"}</Text>}
          </PressableScale>
        </View>}
      </ScrollView>
    </Sheet>
  </>;
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: spacing.l, marginTop: 10,
    borderRadius: 12, minHeight: 46, paddingHorizontal: 14 },
  summary: { ...typeScale.footnote, fontWeight: "500", flex: 1 },
  body: { paddingHorizontal: spacing.l, paddingBottom: spacing.xl, gap: 12 },
  question: { ...typeScale.headline, fontWeight: "600", marginBottom: 4 },
  option: { flexDirection: "row", alignItems: "center", borderRadius: 14, padding: 15, gap: 14, borderWidth: 1 },
  key: { ...typeScale.body, fontWeight: "700" },
  detail: { ...typeScale.footnote, marginTop: 6 },
  pager: { gap: 8 },
  footer: { flexDirection: "row", gap: 12, marginTop: 8 },
  chip: { paddingHorizontal: 18, minHeight: 46, borderRadius: 12, alignItems: "center", justifyContent: "center" }
});
