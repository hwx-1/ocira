import { useEffect, useRef, useState } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { SpotArt } from "../components/SpotArt";
import { ExternalLink } from "lucide-react-native";
import {
  REVIEW_CAPABILITY, reviewEvidence, reviewPullUrl, reviewRequest, validateReviewReply, type ReviewDecision
} from "./bot-review";
import type { TaskBotReview } from "../lib/types";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing, typeScale } from "../theme/tokens";
import { Banner, Button, Pill, PressableScale, Sheet } from "../components/ui";

const labels = { pending: "待验收", accepted: "已接受", returned: "已退回", superseded: "已过期" };

function hint(receipt: TaskBotReview, ready: boolean) {
  if (receipt.state === "superseded") return "原版本已过期，请在电脑上核对最新结果。";
  if (receipt.state === "accepted") return "已记录本轮验收。工作区和远端分支保持原状。";
  if (receipt.state === "returned") return receipt.canFollowUp
    ? "在下方输入补充要求并发送，Bot 才会继续处理。"
    : "结果已退回。请在电脑上补充要求，或先开放远程下发任务。";
  if (!ready) return "连接原电脑并同步后才能验收。";
  if (!receipt.canReview) return "当前只读。可在电脑的连接设置中开启「允许手机验收 Bot 结果」。";
  return "请先核对本轮输出和文件变更。验收只记录决定。";
}

/** The parent keys each card by the pairing, task and attempt. A new result requires a new confirmation. */
export function BotReviewCard({ receipt, busy }: { receipt: TaskBotReview; busy: boolean }) {
  const { theme } = useTheme();
  const { state, peerOnline, capabilities, request, refresh } = useRemote();
  const ready = state === "connected" && peerOnline && capabilities.includes(REVIEW_CAPABILITY);
  const [decision, setDecision] = useState<ReviewDecision | null>(null);
  const [confirmed, setConfirmed] = useState<TaskBotReview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const current = confirmed && receipt.state === "pending" ? confirmed : receipt;
  const actionable = Boolean(reviewRequest(current, "accepted", ready));
  const accepted = decision === "accepted";
  const pull = current.pullRequest;
  const url = reviewPullUrl(pull);

  useEffect(() => {
    if (!actionable || busy) setDecision(null);
  }, [actionable, busy]);

  async function submit() {
    if (busy || lock.current || !decision) return;
    const params = reviewRequest(current, decision, ready);
    if (!params) return;
    lock.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const reply = await request<TaskBotReview>("task.reviewBotResult", params);
      setConfirmed(validateReviewReply(current, decision, reply));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "暂时无法核对验收结果，请刷新后重试。");
    } finally {
      setDecision(null);
      setSaving(false);
      lock.current = false;
      // A lost reply can still correspond to a committed decision. Re-read, never auto-submit.
      void refresh();
    }
  }

  const evidence = reviewEvidence(current);
  const title = `${current.botName} · 第 ${current.round} 轮`;
  const railColor = current.state === "accepted" ? theme.green : current.state === "pending" ? theme.amber : current.state === "returned" ? theme.red : theme.textTertiary;
  return (
    <View style={[styles.card, theme.monochrome ? { borderRadius: 0, borderWidth: 0, paddingLeft: 0, paddingRight: 0 } : { borderColor: current.state === "pending" ? theme.amberBorder : theme.border, backgroundColor: theme.bgElevated }]}>
      <View style={[styles.row, styles.receiptHead, { borderBottomColor: theme.border }]}>
        {!theme.monochrome && <SpotArt kind={current.state === "returned" ? "edit" : "review"} size={42} />}
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={2}>{title}</Text>
        <Pill label={labels[current.state]} tone={current.state === "accepted" ? "green" : current.state === "pending" ? "amber" : "neutral"} />
      </View>
      <Text style={[typeScale.callout, { color: railColor, fontWeight: "600" }]}>{evidence}</Text>
      {current.commitSha ? (
        <Text selectable style={[styles.sha, { color: theme.textSecondary }]}>提交 {current.commitSha.slice(0, 12)}</Text>
      ) : null}
      {pull && url ? (
        <PressableScale accessibilityRole="link" accessibilityLabel={`打开原 PR，${pull.repository} #${pull.pullNumber}`}
          style={styles.link} onPress={() => void Linking.openURL(url).catch(() => setProblem("无法打开原 PR。"))}>
          <ExternalLink size={15} color={theme.text} />
          <Text style={[styles.linkText, { color: theme.text }]}>{pull.repository} #{pull.pullNumber}</Text>
        </PressableScale>
      ) : null}
      <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>{hint(current, ready)}</Text>
      {problem ? <Banner text={problem} tone="red" onDismiss={() => setProblem(null)} /> : null}
      {actionable ? (
        <View style={styles.row}>
          <View style={styles.action}><Button label="退回补充" variant="secondary" size="sm" disabled={busy || saving}
            onPress={() => setDecision("returned")} /></View>
          <View style={styles.action}><Button label="接受结果" size="sm" disabled={busy || saving}
            onPress={() => setDecision("accepted")} /></View>
        </View>
      ) : null}
      <Sheet art={accepted ? "review" : "edit"} centered title={accepted ? "接受这份结果？" : "退回这份结果？"} visible={decision !== null && actionable && !busy}
        onClose={() => setDecision(null)} dismissible={!saving}>
        <ScrollView contentContainerStyle={styles.sheet}>
          <Text style={[typeScale.headline, { color: theme.text }]}>{title}</Text>
          <Text style={[typeScale.body, { color: theme.text }]}>{evidence}</Text>
          {current.commitSha ? <Text selectable style={[styles.sha, styles.version, { color: theme.textSecondary }]}>{current.commitSha}</Text> : null}
          <Text style={[typeScale.body, { color: theme.textSecondary }]}>{accepted
            ? "只确认这一轮结果，不会应用改动、推送代码或合并 PR。"
            : "只记录退回。发送新的补充要求后，Bot 才会继续处理。"}</Text>
          <Button label={accepted ? "确认接受" : "确认退回"} loading={saving} onPress={() => void submit()} />
          <Button label="取消" variant="ghost" disabled={saving} onPress={() => setDecision(null)} />
        </ScrollView>
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: spacing.s,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.m,
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  receiptHead: { paddingBottom: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  version: { fontSize: 10, lineHeight: 16 },
  row: { flexDirection: "row", gap: spacing.s, alignItems: "center", flexWrap: "wrap" },
  title: { ...typeScale.body, fontWeight: "600", flex: 1, minWidth: 0 },
  sha: { ...typeScale.footnote, fontFamily: monoFont },
  link: { flexDirection: "row", gap: spacing.s, alignItems: "center", minHeight: 44 },
  linkText: { ...typeScale.callout, fontWeight: "600", flexShrink: 1 },
  action: { flexBasis: 112, flexGrow: 1 },
  sheet: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m }
});
