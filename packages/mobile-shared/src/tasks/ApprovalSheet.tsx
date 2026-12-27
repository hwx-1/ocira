import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { spacing, typeScale } from "../theme/tokens";
import { ApprovalCard } from "./ApprovalCard";
import { Banner, Button, Field, Sheet } from "../components/ui";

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
  const pending = approvals.filter((item) => !item.status || item.status === "pending");
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");

  const rejecting = pending.find((item) => item.approvalId === rejectingId);
  useEffect(() => {
    if (!visible || (rejectingId && !rejecting)) {
      setRejectingId(null);
      setFeedback("");
      setError(null);
    }
  }, [visible, rejecting, rejectingId]);

  const handleResolve = async (approvalId: string, approved: boolean, reason?: string) => {
    const current = pending.find((item) => item.approvalId === approvalId);
    if (!current || submitting.current || !peerOnline) return;
    const isPlan = current.actionType === "plan.review";
    if (!approved && isPlan && !reason?.trim()) {
      setRejectingId(approvalId);
      setFeedback("");
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await resolveApproval(approvalId, approved, reason);
      setRejectingId(null);
      setFeedback("");
      if (pending.length <= 1) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <Sheet art={rejecting ? "edit" : "review"}
      onBack={rejecting ? () => setRejectingId(null) : undefined}
      visible={visible}
      onClose={() => {
        setRejectingId(null);
        onClose();
      }}
      title={rejecting ? "驳回计划" : `待审批（${pending.length}）`}
      dismissible={!busy}
    >
      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        key={rejecting?.approvalId ?? "pending"}
      >
        {!peerOnline ? <Banner text="电脑已离线，重新连接后可审批。" tone="amber" /> : null}
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        {rejecting ? (
          <View style={styles.rejectWrap}>
            <Text style={[styles.hint, { color: theme.textSecondary }]}>
              {rejecting.summary}{"\n"}调整意见会写入任务记录，并交给下一轮执行。
            </Text>
            <Field
              accessibilityLabel="调整意见，必填"
              editable={!busy}
              value={feedback}
              onChangeText={setFeedback}
              placeholder="例如：不要修改这个文件；先补充测试；命令限定在项目目录"
              multiline
              maxLength={2000}
              autoFocus
            />
            <View style={styles.rejectActions}>
              <Button label="返回" variant="secondary" disabled={busy} onPress={() => setRejectingId(null)} style={styles.flex} />
              <Button
                label="确认拒绝"
                variant="danger"
                loading={busy}
                disabled={!feedback.trim() || busy || !peerOnline}
                onPress={() => void handleResolve(rejecting.approvalId, false, feedback.trim())}
                style={styles.flex}
              />
            </View>
          </View>
        ) : pending.length === 0 ? (
          <Text style={[styles.empty, { color: theme.textTertiary }]}>当前没有待处理的审批</Text>
        ) : (
          pending.map((approval) => (
            <ApprovalCard
              key={approval.approvalId}
              approval={approval}
              busy={busy || !peerOnline}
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
