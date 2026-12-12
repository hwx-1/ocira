import { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { spacing, typeScale } from "../theme/tokens";
import { ApprovalCard } from "./ApprovalCard";
import { Banner, Button, Field, Sheet } from "./ui";

/** 审批确认底部抽屉：可在首页与任务页直接处理全部待审批（含计划驳回反馈） */
export function ApprovalSheet({
  visible,
  onClose
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const { theme } = useTheme();
  const { approvals, resolveApproval, peerOnline } = useRemote();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");

  const handleResolve = async (approvalId: string, approved: boolean, reason?: string) => {
    if (!peerOnline) {
      setError("桌面端当前离线，不能处理实时审批。");
      return;
    }
    const isPlan = approvals.some(
      (item) => item.approvalId === approvalId && item.actionType === "plan.review"
    );
    if (!approved && isPlan && !reason?.trim()) {
      setRejectingId(approvalId);
      setFeedback("");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await resolveApproval(approvalId, approved, reason);
      setRejectingId(null);
      setFeedback("");
      if (approvals.length <= 1) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      visible={visible}
      onClose={() => {
        setRejectingId(null);
        onClose();
      }}
      title={rejectingId ? "拒绝并反馈给 Agent" : `待审批（${approvals.length}）`}
    >
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
        {!peerOnline ? (
          <Banner text="桌面端当前离线，不能批准或拒绝实时审批；以下仅为最近同步记录。" tone="amber" />
        ) : null}

        {rejectingId ? (
          <View style={styles.rejectWrap}>
            <Text style={[styles.hint, { color: theme.textSecondary }]}>
              计划驳回必须说明调整方向，意见会写入任务记录并在下次续跑时交给模型。
            </Text>
            <Field
              value={feedback}
              onChangeText={setFeedback}
              placeholder="例如：不要修改这个文件；先补充测试；命令限定在项目目录"
              multiline
              maxLength={2000}
              autoFocus
            />
            <View style={styles.rejectActions}>
              <Button label="返回" variant="secondary" onPress={() => setRejectingId(null)} style={styles.flex} />
              <Button
                label="确认拒绝"
                variant="danger"
                loading={busy}
                disabled={!feedback.trim() || busy || !peerOnline}
                onPress={() => void handleResolve(rejectingId, false, feedback)}
                style={styles.flex}
              />
            </View>
          </View>
        ) : approvals.length === 0 ? (
          <Text style={[styles.empty, { color: theme.textTertiary }]}>当前没有待处理的审批</Text>
        ) : (
          approvals.map((approval) => (
            <ApprovalCard
              key={approval.approvalId}
              approval={approval}
              busy={busy || !peerOnline}
              readOnly={!peerOnline}
              onResolve={(approved) => void handleResolve(approval.approvalId, approved)}
            />
          ))
        )}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  hint: { ...typeScale.footnote, lineHeight: 19 },
  empty: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl },
  rejectWrap: { gap: spacing.m },
  rejectActions: { flexDirection: "row", gap: spacing.s }
});
