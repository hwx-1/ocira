import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, FileCode, ShieldCheck, Terminal } from "lucide-react-native";
import { actionTypeLabel } from "../lib/format";
import type { PendingApproval } from "../lib/types";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, shadow, spacing, typeScale } from "../theme/tokens";
import { DiffView } from "./DiffView";
import { PlanSteps } from "./PlanReviewCard";
import { Appear, Button, PressableScale, StatusDot } from "../components/ui";

/**
 * Codex 悬浮待审批卡片（Floating Approval Dock）：
 * 固定悬浮于底部 PillComposer 对话框正上方，支持多条翻页、一键折叠成紧凑胶囊，以及单手直接允许/拒绝。
 */
export function FloatingApprovalDock({
  approvals,
  busy = false,
  disabled = false,
  onResolve,
  onOpenAll
}: {
  approvals: PendingApproval[];
  busy?: boolean;
  disabled?: boolean;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenAll?: () => void;
}) {
  const { theme } = useTheme();
  const pending = approvals.filter((item) => !item.status || item.status === "pending");
  const [expanded, setExpanded] = useState(true);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (index >= pending.length && pending.length > 0) {
      setIndex(pending.length - 1);
    }
  }, [index, pending.length]);

  if (pending.length === 0) return null;

  const safeIndex = Math.min(index, pending.length - 1);
  const current = pending[safeIndex];
  const payload = current.payload;
  const isPlan = current.actionType === "plan.review";
  const isTerminalComplete = current.actionType === "terminal.complete";
  const actionTitle = isPlan
    ? `执行计划${payload?.round ? ` · 第 ${payload.round} 轮` : ""}`
    : actionTypeLabel(current.actionType);
  const shortSummary =
    payload?.command ||
    current.summary ||
    payload?.plan?.goalSummary ||
    payload?.filePath ||
    actionTitle;

  const step = (delta: number) => {
    void Haptics.selectionAsync().catch(() => undefined);
    setIndex((prev) => (prev + delta + pending.length) % pending.length);
  };

  if (!expanded) {
    return (
      <Appear offset={6} style={styles.wrap}>
        <PressableScale
          accessibilityLabel={`${pending.length} 项待审批，${shortSummary}，点击展开`}
          accessibilityState={{ expanded: false }}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => undefined);
            setExpanded(true);
          }}
          scaleTo={pressScale.subtle}
          style={[
            styles.collapsedCard,
            shadow("floating", theme),
            {
              backgroundColor: theme.bgElevated,
              borderColor: theme.amberBorder
            }
          ]}
        >
          <View style={[styles.rail, { backgroundColor: theme.amber }]} />
          <StatusDot color={theme.amber} pulse size={7} />
          <ShieldCheck size={15} color={theme.amber} strokeWidth={2} />
          <Text style={[styles.collapsedTitle, { color: theme.text }]} numberOfLines={1}>
            {pending.length} 项待审批 · {shortSummary}
          </Text>
          <View style={styles.expandChip}>
            <Text style={[styles.expandText, { color: theme.amber }]}>展开</Text>
            <ChevronUp size={13} color={theme.amber} strokeWidth={2.2} />
          </View>
        </PressableScale>
      </Appear>
    );
  }

  return (
    <Appear key={current.approvalId} offset={16} style={styles.wrap}>
      <View
        style={[
          styles.card,
          shadow("floating", theme),
          {
            backgroundColor: theme.bgElevated,
            borderColor: theme.amberBorder
          }
        ]}
      >
        <View style={[styles.rail, { backgroundColor: theme.amber }]} />

        <View style={styles.header}>
          <ShieldCheck size={16} color={theme.amber} strokeWidth={2.1} />
          <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
            {actionTitle}
          </Text>

          {pending.length > 1 ? (
            <View style={[styles.pager, { backgroundColor: theme.amberBg }]}>
              <PressableScale
                accessibilityLabel="上一条待审批"
                onPress={() => step(-1)}
                hitSlop={6}
                scaleTo={pressScale.strong}
                style={styles.pagerBtn}
              >
                <ChevronLeft size={13} color={theme.textSecondary} strokeWidth={2.2} />
              </PressableScale>
              <Text style={[styles.pagerText, { color: theme.textSecondary }]}>
                {safeIndex + 1}/{pending.length}
              </Text>
              <PressableScale
                accessibilityLabel="下一条待审批"
                onPress={() => step(1)}
                hitSlop={6}
                scaleTo={pressScale.strong}
                style={styles.pagerBtn}
              >
                <ChevronRight size={13} color={theme.textSecondary} strokeWidth={2.2} />
              </PressableScale>
            </View>
          ) : null}

          {onOpenAll && pending.length > 1 ? (
            <PressableScale
              accessibilityLabel="查看全部待审批"
              onPress={onOpenAll}
              hitSlop={6}
              scaleTo={pressScale.subtle}
              style={styles.allBtn}
            >
              <Text style={[styles.allBtnText, { color: theme.textSecondary }]}>全部</Text>
            </PressableScale>
          ) : null}

          <PressableScale
            accessibilityLabel="收起待审批卡片"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => undefined);
              setExpanded(false);
            }}
            hitSlop={8}
            scaleTo={pressScale.strong}
            style={[styles.collapseBtn, { backgroundColor: theme.bgSubtle }]}
          >
            <ChevronDown size={14} color={theme.textSecondary} strokeWidth={2.2} />
          </PressableScale>
        </View>

        <ScrollView
          style={styles.evidenceScroll}
          contentContainerStyle={styles.evidenceBody}
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
        >
          {current.summary && current.summary !== payload?.plan?.goalSummary ? (
            <Text style={[styles.summary, { color: theme.text }]} numberOfLines={3}>
              {current.summary}
            </Text>
          ) : null}
          {payload?.command ? (
            <View style={[styles.monoWell, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <Terminal size={14} color={theme.textTertiary} strokeWidth={2} style={styles.monoIcon} />
              <Text selectable style={[styles.monoText, { color: theme.text }]}>
                {payload.command}
              </Text>
            </View>
          ) : null}
          {payload?.filePath ? (
            <View style={[styles.monoWell, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <FileCode size={14} color={theme.textTertiary} strokeWidth={2} style={styles.monoIcon} />
              <Text selectable style={[styles.monoText, { color: theme.textSecondary }]}>
                {payload.filePath}
              </Text>
            </View>
          ) : null}
          {payload?.unifiedDiff ? <DiffView diff={payload.unifiedDiff} maxHeight={132} /> : null}
          {payload?.plan ? <PlanSteps plan={payload.plan} /> : null}
        </ScrollView>

        <View style={styles.actions}>
          <Button
            label={isPlan ? "驳回" : isTerminalComplete ? "保留草稿" : "拒绝"}
            accessibilityLabel={`拒绝：${actionTitle}`}
            variant="secondary"
            size="sm"
            disabled={busy || disabled}
            onPress={() => onResolve(current.approvalId, false)}
            style={styles.actionBtn}
          />
          <Button
            label={isPlan ? "允许并执行" : isTerminalComplete ? "确认并提交" : "允许"}
            accessibilityLabel={`允许：${actionTitle}`}
            size="sm"
            disabled={busy || disabled}
            onPress={() => onResolve(current.approvalId, true)}
            style={styles.actionBtn}
          />
        </View>
      </View>
    </Appear>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: spacing.m,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs
  },
  card: {
    borderRadius: radius.l,
    borderWidth: 1,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingTop: spacing.m - 2,
    paddingBottom: spacing.m - 2,
    gap: spacing.s + 2,
    overflow: "hidden"
  },
  collapsedCard: {
    minHeight: 44,
    borderRadius: radius.m,
    borderWidth: 1,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.s,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    overflow: "hidden"
  },
  rail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3
  },
  collapsedTitle: {
    ...typeScale.footnote,
    fontWeight: "600",
    flex: 1
  },
  expandChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2
  },
  expandText: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  title: {
    ...typeScale.callout,
    fontWeight: "600",
    flex: 1
  },
  pager: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.pill,
    paddingHorizontal: 4,
    height: 24,
    gap: 2
  },
  pagerBtn: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center"
  },
  pagerText: {
    fontFamily: monoFont,
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  allBtn: {
    paddingHorizontal: 6,
    height: 26,
    justifyContent: "center"
  },
  allBtnText: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  collapseBtn: {
    width: 26,
    height: 26,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  evidenceScroll: {
    maxHeight: 164
  },
  evidenceBody: {
    gap: spacing.s
  },
  summary: {
    ...typeScale.footnote,
    lineHeight: 19
  },
  monoWell: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.s,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.s + 2,
    paddingVertical: spacing.s
  },
  monoIcon: {
    marginTop: 2
  },
  monoText: {
    fontFamily: monoFont,
    fontSize: 12,
    lineHeight: 18,
    flex: 1
  },
  actions: {
    flexDirection: "row",
    gap: spacing.s
  },
  actionBtn: {
    flex: 1
  }
});
