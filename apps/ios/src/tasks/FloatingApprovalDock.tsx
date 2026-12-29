import { useEffect, useState } from "react";
import { Keyboard, ScrollView, StyleSheet, Text } from "react-native";
import { ChevronRight, ShieldCheck } from "lucide-react-native";
import { Button, Field, PressableScale, Sheet } from "@/components/ui";
import { ListRow } from "@/components/ChatChrome";
import { actionTypeLabel } from "@/lib/format";
import { useTheme } from "@/theme/ThemeProvider";
import { ApprovalCard } from "@/tasks/ApprovalCard";
import type { FloatingApprovalDock as SharedDock } from "@shared/src/tasks/FloatingApprovalDock";

// Keep the editor's height independent of the amount of evidence in a request.
// The selected approval is bound by ID so live changes cannot retarget a tap.
export function FloatingApprovalDock({ approvals, busy, disabled, onResolve, onOpenAll }: Parameters<typeof SharedDock>[0]) {
  const { theme } = useTheme();
  const rows = approvals.filter(a => !a.status || a.status === "pending");
  const [id, setId] = useState<string>();
  const [list, setList] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const current = rows.find(a => a.approvalId === id);
  const close = () => { setId(undefined); setList(false); setRejecting(false); setReason(""); };
  useEffect(() => {
    if ((id && !current) || !rows.length) { setId(undefined); setList(false); setRejecting(false); setReason(""); }
  }, [id, current, rows.length]);
  if (!rows.length) return null;
  const first = rows[0];
  const plan = current?.actionType === "plan.review";
  const block = !!busy || !!disabled;
  const title = list ? "待审批" : rejecting ? plan ? "驳回计划" : "拒绝操作" : plan ? "确认执行计划" : "确认操作";
  const resolve = (ok: boolean) => {
    if (!current || block) return;
    if (!ok && current.actionType !== "terminal.complete" && !rejecting) { setRejecting(true); return; }
    if (!ok && plan && !reason.trim()) return;
    onResolve(current.approvalId, ok, ok ? undefined : reason.trim() || undefined);
    close();
  };
  return <>
    <PressableScale accessibilityLabel={"查看 " + rows.length + " 项待审批"} style={[styles.row, { borderTopColor: theme.border }]}
      onPress={() => {
        Keyboard.dismiss();
        if (rows.length > 1 && onOpenAll) onOpenAll();
        else if (rows.length > 1) setList(true);
        else setId(first.approvalId);
      }}>
      <ShieldCheck color={theme.text} size={19} />
      <Text numberOfLines={1} style={{ color: theme.text, fontWeight: "600", fontSize: 15 }}>
        {rows.length > 1 ? rows.length + " 项待审批" : first.actionType === "plan.review" ? "确认计划" : "等待审批"}
      </Text>
      <Text numberOfLines={1} style={{ color: theme.textSecondary, flex: 1 }}>{first.summary || actionTypeLabel(first.actionType)}</Text>
      <ChevronRight size={17} color={theme.textSecondary} />
    </PressableScale>
    <Sheet art="review" page={plan && !rejecting} visible={list || !!current} title={title} onClose={close} dismissible={!busy}
      onBack={rejecting ? () => setRejecting(false) : !list && rows.length > 1 ? () => { setList(true); setId(undefined); } : undefined}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {list ? rows.map(a => <ListRow key={a.approvalId} title={actionTypeLabel(a.actionType)} icon={ShieldCheck}
          hideBorder={false} subtitle={a.summary} chevron onPress={() => { setId(a.approvalId); setReason(""); setList(false); }} />)
          : current && (rejecting ? <>
          <Field autoFocus multiline maxLength={2000} style={{ maxHeight: 150 }} label={plan ? "调整意见（必填）" : "反馈（选填）"}
            value={reason} onChangeText={setReason} placeholder="说明需要调整的地方" />
          <Button label={plan ? "确认驳回" : "确认拒绝"} onPress={() => resolve(false)} disabled={block || (plan && !reason.trim())} variant="danger" />
        </> : <ApprovalCard approval={current} busy={block} onResolve={resolve} />)}
      </ScrollView>
    </Sheet>
  </>;
}
const styles = StyleSheet.create({
  row: { minHeight: 48, borderTopWidth: StyleSheet.hairlineWidth, marginHorizontal: 20, gap: 9, alignItems: "center", flexDirection: "row" },
  content: { paddingHorizontal: 20, paddingBottom: 20, gap: 14 }
});
