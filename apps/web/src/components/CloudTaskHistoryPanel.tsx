"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Archive,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Cpu,
  History,
  Loader2,
  LogIn,
  RadioTower,
  RefreshCw,
  ShieldCheck
} from "lucide-react";
import type {
  CloudTaskApprovalView,
  CloudTaskDetail,
  CloudTaskEventView,
  CloudTaskFollowUpView,
  CloudTaskRoundView,
  CloudTaskSummary
} from "@myagent/protocol-sdk";
import { cloudApi } from "@/lib/cloud-api";
import { loadPairings } from "@/lib/remote-client";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

/**
 * 云端任务历史（只读）：浏览桌面端同步上来的任务、轮次、追问、审批与事件。
 * 本页只读；需要操作桌面端时跳到 /remote，经端到端加密通道接管，不在云端发明文控制指令。
 */

const LIST_PAGE_SIZE = 30;
const EVENT_PAGE_SIZE = 100;

const STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  awaiting_approval: "等待审批",
  succeeded: "已完成",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
  cancelled: "已取消",
  waiting_input: "等待回答",
  interrupted: "已中断"
};

const APPROVAL_LABELS: Record<string, string> = {
  pending: "待处理",
  approved: "已通过",
  allowed: "已通过",
  rejected: "已拒绝",
  denied: "已拒绝",
  expired: "已过期"
};

/** 轮次执行记录里允许直接展示的安全字段；其余一律只放在折叠 JSON 里。 */
const ROUND_SAFE_FIELDS: Array<{ key: string; label: string; block?: boolean }> = [
  { key: "prompt", label: "本轮提示", block: true },
  { key: "model", label: "模型" },
  { key: "modelId", label: "模型 ID" },
  { key: "modelChoice", label: "模型选择" },
  { key: "expertId", label: "专家" },
  { key: "status", label: "状态" },
  { key: "mode", label: "模式" },
  { key: "effort", label: "推理强度" }
];

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? (status || "未知");
}

function statusVariant(status: string): "success" | "warning" | "destructive" | "secondary" {
  if (status === "succeeded" || status === "completed") return "success";
  if (status === "failed" || status === "interrupted") return "destructive";
  if (status === "queued" || status === "running" || status === "awaiting_approval") return "warning";
  return "secondary";
}

function approvalLabel(status: string): string {
  return APPROVAL_LABELS[status] ?? (status || "未知");
}

function approvalVariant(status: string): "success" | "destructive" | "secondary" {
  if (status === "approved" || status === "allowed") return "success";
  if (status === "rejected" || status === "denied") return "destructive";
  return "secondary";
}

function fmtTime(ts?: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function taskTitle(task: CloudTaskSummary): string {
  return task.title?.trim() || task.prompt?.trim().slice(0, 80) || "未命名任务";
}

/** 只接受标量；对象/数组不放主页，避免把未知大 JSON 渲染出来。 */
function scalarText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/** 已知的小对象（如 modelChoice）用截断后的紧凑 JSON 展示。 */
function compactText(value: unknown, max = 160): string | null {
  const scalar = scalarText(value);
  if (scalar) return scalar;
  if (value === null || value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (!text || text === "{}" || text === "[]") return null;
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return null;
  }
}

function describeTaskEvent(event: Record<string, unknown>): string {
  const type = String(event.type ?? "");
  const status = scalarText(event.status);
  const summary = scalarText(event.summary);
  const title = scalarText(event.title) ?? scalarText(event.nodeId);
  switch (type) {
    case "task.queued":
      return "任务进入队列";
    case "task.started":
      return "任务开始执行";
    case "task.finished":
      return status ? `任务结束：${status}` : "任务结束";
    case "task.follow_up_queued":
      return "追问已排队";
    case "approval.required":
      return summary ? `需要审批：${summary}` : "需要审批";
    case "approval.resolved":
      return "审批已处理";
    case "dag.node_update":
      return `节点${title ? ` ${title}` : ""}${status ? `：${status}` : ""}`;
    default:
      return type || "事件";
  }
}

function mergeEvents(incoming: CloudTaskEventView[], existing: CloudTaskEventView[]): CloudTaskEventView[] {
  const bySeq = new Map<number, CloudTaskEventView>();
  for (const record of [...incoming, ...existing]) bySeq.set(record.seq, record);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function JsonDetails({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="group mt-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground">
        <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" aria-hidden="true" />
        {label}
      </summary>
      <pre className="mt-1 max-h-56 overflow-auto rounded-md border border-border bg-surface p-2 font-mono text-[11px] leading-4 text-foreground-secondary">
        {JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

function Section({
  title,
  count,
  action,
  children
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border-t border-border px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-caption font-medium text-foreground">
          {title}
          {typeof count === "number" && <span className="tabular-nums text-muted-foreground">{count}</span>}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function RoundItem({ round }: { round: CloudTaskRoundView }) {
  const fields: Array<{ key: string; label: string; block: boolean; value: string }> = [];
  for (const { key, label, block } of ROUND_SAFE_FIELDS) {
    const value = key === "modelChoice" ? compactText(round.execution?.[key]) : scalarText(round.execution?.[key]);
    if (value) fields.push({ key, label, block: Boolean(block), value });
  }

  return (
    <li className="rounded-lg border border-border p-2.5">
      <div className="flex items-center gap-2 text-[11px]">
        <span className="font-medium text-foreground">第 {round.round} 轮</span>
        <span className="text-muted-foreground">{fmtTime(round.createdAt)}</span>
      </div>
      {fields.length > 0 && (
        <dl className="mt-1.5 space-y-1">
          {fields.map((field) => (
            <div key={field.key} className="flex gap-2 text-[11px]">
              <dt className="w-14 shrink-0 text-muted-foreground">{field.label}</dt>
              <dd
                title={field.block ? undefined : field.value}
                className={`min-w-0 flex-1 text-foreground-secondary ${
                  field.block ? "max-h-40 overflow-auto whitespace-pre-wrap break-words" : "truncate"
                }`}
              >
                {field.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <JsonDetails label="查看该轮原始 JSON" value={round.execution} />
    </li>
  );
}

function FollowUpItem({ item }: { item: CloudTaskFollowUpView }) {
  const model = compactText(item.modelChoice, 80);
  return (
    <li className="rounded-lg border border-border p-2.5 text-[11px]">
      <p className="whitespace-pre-wrap break-words text-foreground-secondary">{item.prompt}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <span>{fmtTime(item.createdAt)}</span>
        {item.attachmentIds.length > 0 && <span>附件 {item.attachmentIds.length}</span>}
        {item.expertId && <span>专家 {item.expertId}</span>}
        {model && <span className="truncate">模型 {model}</span>}
      </div>
    </li>
  );
}

function ApprovalItem({ item }: { item: CloudTaskApprovalView }) {
  const command = scalarText(item.payload?.command);
  return (
    <li className="rounded-lg border border-border p-2.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">{item.summary || item.actionType}</span>
        <Badge variant={approvalVariant(item.status)} className="px-1.5 py-0 text-[11px]">
          {approvalLabel(item.status)}
        </Badge>
        <span className="ml-auto text-muted-foreground">{fmtTime(item.createdAt)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <span>类型 {item.actionType}</span>
        {item.resolvedAt && <span>处理于 {fmtTime(item.resolvedAt)}</span>}
      </div>
      {command && (
        <pre className="mt-1 overflow-x-auto rounded-md bg-surface px-2 py-1 font-mono text-[11px] leading-4 text-foreground-secondary">
          {command}
        </pre>
      )}
      <JsonDetails label="查看审批原始 JSON" value={item.payload} />
    </li>
  );
}

interface CloudTaskHistoryPanelProps {
  signedIn: boolean;
  onRequireAuth: () => void;
}

export function CloudTaskHistoryPanel({ signedIn, onRequireAuth }: CloudTaskHistoryPanelProps) {
  const [archived, setArchived] = useState(false);
  const [tasks, setTasks] = useState<CloudTaskSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selected, setSelected] = useState<CloudTaskSummary | null>(null);
  const [detail, setDetail] = useState<CloudTaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [events, setEvents] = useState<CloudTaskEventView[]>([]);
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsLoadingMore, setEventsLoadingMore] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [pairedHosts, setPairedHosts] = useState<string[]>([]);

  const listReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const eventRevision = useRef(0);
  const eventsReqRef = useRef(0);

  // 本浏览器是否已配对桌面端：只读本地配对记录，绝不在这里发起任何控制请求。
  useEffect(() => {
    setPairedHosts(loadPairings().map((item) => item.hostName).filter(Boolean));
  }, []);

  const reloadTasks = useCallback(async (archivedFlag: boolean) => {
    const reqId = ++listReqRef.current;
    setLoading(true);
    setListError(null);
    try {
      const page = await cloudApi.listHistoryTasks({ limit: LIST_PAGE_SIZE, archived: archivedFlag });
      if (reqId !== listReqRef.current) return;
      setTasks(page.tasks);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (reqId !== listReqRef.current) return;
      setListError(rpcErrorMessage(err, "任务历史加载失败，请重试"));
    } finally {
      if (reqId === listReqRef.current) setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setListError(null);
    try {
      const page = await cloudApi.listHistoryTasks({ limit: LIST_PAGE_SIZE, archived, cursor: nextCursor });
      // 追加而不覆盖；同一页重复返回的行按 deviceId/taskId 去重。
      setTasks((prev) => {
        const seen = new Set(prev.map((task) => `${task.deviceId}/${task.id}`));
        return [...prev, ...page.tasks.filter((task) => !seen.has(`${task.deviceId}/${task.id}`))];
      });
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setListError(rpcErrorMessage(err, "加载更多任务失败，请重试"));
    } finally {
      setLoadingMore(false);
    }
  }, [archived, loadingMore, nextCursor]);

  const loadDetail = useCallback(async (task: CloudTaskSummary) => {
    const reqId = ++detailReqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const result = await cloudApi.getHistoryTask(task.deviceId, task.id);
      if (reqId !== detailReqRef.current) return;
      setDetail(result);
    } catch (err) {
      if (reqId !== detailReqRef.current) return;
      setDetailError(rpcErrorMessage(err, "任务详情加载失败，请重试"));
    } finally {
      if (reqId === detailReqRef.current) setDetailLoading(false);
    }
  }, []);

  const loadEvents = useCallback(async (task: CloudTaskSummary) => {
    const reqId = ++eventsReqRef.current;
    setEventsLoading(true);
    setEventsError(null);
    try {
      const page = await cloudApi.listHistoryTaskEvents(task.deviceId, task.id, { limit: EVENT_PAGE_SIZE });
      if (reqId !== eventsReqRef.current) return;
      eventRevision.current = page.historyRevision ?? 0;
      setEvents(mergeEvents(page.events, []));
      setEventsHasMore(page.hasMore);
      setNextBeforeSeq(page.nextBeforeSeq);
    } catch (err) {
      if (reqId !== eventsReqRef.current) return;
      setEventsError(rpcErrorMessage(err, "任务事件加载失败，请重试"));
    } finally {
      if (reqId === eventsReqRef.current) setEventsLoading(false);
    }
  }, []);

  const openTask = useCallback(
    (task: CloudTaskSummary) => {
      detailReqRef.current += 1;
      eventsReqRef.current += 1;
      setSelected(task);
      setDetail(null);
      setDetailError(null);
      setEvents([]);
      setEventsHasMore(false);
      setNextBeforeSeq(null);
      setEventsError(null);
      void loadDetail(task);
      void loadEvents(task);
    },
    [loadDetail, loadEvents]
  );

  const loadEarlierEvents = useCallback(async () => {
    if (!selected || nextBeforeSeq == null || eventsLoadingMore) return;
    const before = nextBeforeSeq;
    const reqId = eventsReqRef.current;
    setEventsLoadingMore(true);
    setEventsError(null);
    try {
      const page = await cloudApi.listHistoryTaskEvents(selected.deviceId, selected.id, {
        limit: EVENT_PAGE_SIZE,
        beforeSeq: before
      });
      if (reqId !== eventsReqRef.current) return;
      if (eventRevision.current !== (page.historyRevision ?? 0)) {
        openTask(selected);
        return;
      }
      setEvents((prev) => mergeEvents(page.events, prev));
      setEventsHasMore(page.hasMore);
      setNextBeforeSeq(page.nextBeforeSeq);
    } catch (err) {
      if (reqId !== eventsReqRef.current) return;
      setEventsError(rpcErrorMessage(err, "更早的事件加载失败，请重试"));
    } finally {
      setEventsLoadingMore(false);
    }
  }, [eventsLoadingMore, nextBeforeSeq, selected, openTask]);

  // 未登录不请求；登录态或归档筛选变化时重新拉第一页。
  useEffect(() => {
    if (!signedIn) {
      listReqRef.current += 1;
      detailReqRef.current += 1;
      eventsReqRef.current += 1;
      setTasks([]);
      setHasMore(false);
      setNextCursor(null);
      setLoading(false);
      setListError(null);
      setSelected(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setEvents([]);
      setEventsHasMore(false);
      setNextBeforeSeq(null);
      setEventsError(null);
      setEventsLoading(false);
      return;
    }
    void reloadTasks(archived);
  }, [signedIn, archived, reloadTasks]);

  if (!signedIn) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10">
        <Card>
          <CardContent className="space-y-4 py-10 text-center">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-muted">
              <History className="h-6 w-6 text-muted-foreground" />
            </div>
            <div>
              <h2 className="text-lg font-semibold">登录云端账号后查看云端任务历史</h2>
              <p className="mt-1 text-caption text-muted-foreground">
                任务、轮次、追问与事件由桌面端同步到你的云端账号；这里只做只读浏览，实时操作仍需在远控页连接已配对的桌面端。
              </p>
            </div>
            <Button onClick={onRequireAuth} className="gap-1.5">
              <LogIn className="h-4 w-4" />
              登录 / 注册
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const takeoverHref = selected
    ? `/remote?taskId=${encodeURIComponent(selected.id)}&deviceId=${encodeURIComponent(selected.deviceId)}`
    : "/remote";

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2 text-title-sm font-semibold">
            <History className="h-4 w-4" aria-hidden="true" />
            云端任务历史
            <Badge variant="outline">只读云端历史</Badge>
          </h1>
          <p className="mt-1 text-caption text-muted-foreground">
            桌面端同步到云端的完整任务记录：轮次、追问、审批与事件时间线。此页不提供任何实时控制。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            aria-pressed={archived}
            onClick={() => setArchived((prev) => !prev)}
            className="h-8 gap-1 rounded-lg text-caption"
          >
            <Archive className="h-3.5 w-3.5" />
            {archived ? "查看未归档" : "查看已归档"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void reloadTasks(archived)}
            className="h-8 gap-1 rounded-lg text-caption"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            刷新
          </Button>
        </div>
      </header>

      {listError && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3 py-2 text-caption text-[color:var(--danger-fg)]"
        >
          <span>{listError}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void reloadTasks(archived)}
            className="h-7 gap-1 text-caption"
          >
            <RefreshCw className="h-3 w-3" />
            重试
          </Button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
        {/* 列表 */}
        <Card className="flex min-h-0 flex-col overflow-hidden lg:max-h-[calc(100dvh-8rem)]">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <h2 className="flex items-center gap-1.5 text-caption font-medium text-foreground">
              {archived ? "已归档任务" : "任务"}
              <span className="tabular-nums text-muted-foreground">{tasks.length}</span>
            </h2>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-label="正在加载任务" />}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
            {tasks.length === 0 && !loading && !listError ? (
              <p className="px-2 py-6 text-center text-caption leading-5 text-muted-foreground">
                {archived ? "还没有已归档的云端任务。" : "还没有云端任务：请在桌面端开启任务同步后重试。"}
              </p>
            ) : (
              <ul className="space-y-0.5" aria-label="云端任务列表">
                {tasks.map((task) => {
                  const active = selected?.deviceId === task.deviceId && selected?.id === task.id;
                  return (
                    <li key={`${task.deviceId}/${task.id}`}>
                      <button
                        type="button"
                        onClick={() => openTask(task)}
                        aria-current={active ? "true" : undefined}
                        className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors ${
                          active ? "bg-background shadow-sm" : "hover:bg-background/60"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`min-w-0 flex-1 truncate text-caption ${
                              active ? "font-medium text-foreground" : "text-foreground-secondary"
                            }`}
                            title={taskTitle(task)}
                          >
                            {taskTitle(task)}
                          </span>
                          <Badge variant={statusVariant(task.status)} className="shrink-0 px-1.5 py-0 text-[11px]">
                            {statusLabel(task.status)}
                          </Badge>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{task.deviceName || task.deviceId}</span>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0 tabular-nums">{fmtTime(task.updatedAt)}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {hasMore && (
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadMore()}
                className="mt-1 flex h-8 w-full items-center justify-center gap-1.5 rounded-md text-[11px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground disabled:opacity-60"
              >
                {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
                加载更多
              </button>
            )}
          </div>
        </Card>

        {/* 详情 */}
        <Card className="min-w-0 overflow-hidden">
          {!selected ? (
            <CardContent className="flex flex-col items-center gap-2 py-16 text-center">
              <History className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
              <p className="text-caption text-muted-foreground">从左侧选择一个任务，查看轮次、追问、审批与事件。</p>
            </CardContent>
          ) : (
            <div className="min-w-0">
              <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-3 pt-3">
                <div className="min-w-0">
                  <h2 className="truncate text-body font-semibold" title={taskTitle(selected)}>
                    {taskTitle(selected)}
                  </h2>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Badge variant={statusVariant(selected.status)} className="px-1.5 py-0 text-[11px]">
                      {statusLabel(selected.status)}
                    </Badge>
                    <span className="truncate">{selected.deviceName || selected.deviceId}</span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{selected.workspaceName || selected.workspacePath}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">更新 {fmtTime(selected.updatedAt)}</span>
                  </div>
                </div>
                <Badge variant="secondary" className="shrink-0">
                  只读云端历史
                </Badge>
              </div>

              {/* 实时接管：只跳转远控页，不在云端发明文控制指令 */}
              <div className="mx-4 mb-3 rounded-lg border border-border bg-surface px-3 py-2">
                <div className="flex flex-wrap items-center gap-2 text-caption">
                  <RadioTower className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="font-medium text-foreground">实时接管</span>
                  <Badge variant="outline" className="px-1.5 py-0 text-[11px]">
                    需原桌面已配对且在线
                  </Badge>
                  <Link
                    href={takeoverHref}
                    className="ml-auto inline-flex items-center gap-1 rounded-md border border-border-strong px-2 py-1 text-[11px] text-foreground-secondary transition-colors hover:bg-background hover:text-foreground"
                  >
                    前往远控页
                    <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                  </Link>
                </div>
                <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                  {pairedHosts.length > 0
                    ? `本浏览器已配对 ${pairedHosts.length} 台桌面端（${pairedHosts.slice(0, 3).join("、")}${
                        pairedHosts.length > 3 ? " 等" : ""
                      }）：可在远控页连接后选择该任务实时操作。云端历史本身只读。`
                    : "本浏览器还没有配对记录：请先在原桌面端「设置 → 连接 → 远程操作」生成配对码，再到远控页完成配对；桌面端离线时无法接管。"}
                </p>
              </div>

              <Section title="任务摘要">
                <p className="whitespace-pre-wrap break-words text-caption leading-5 text-foreground-secondary">
                  {selected.prompt || "（无提示）"}
                </p>
                <dl className="mt-2 grid gap-1 text-[11px] sm:grid-cols-2">
                  <div className="flex gap-2">
                    <dt className="w-16 shrink-0 text-muted-foreground">工作区</dt>
                    <dd className="min-w-0 flex-1 truncate text-foreground-secondary" title={selected.workspacePath}>
                      {selected.workspacePath}
                    </dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-16 shrink-0 text-muted-foreground">任务 ID</dt>
                    <dd className="min-w-0 flex-1 truncate font-mono text-foreground-secondary" title={selected.id}>
                      {selected.id}
                    </dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-16 shrink-0 text-muted-foreground">创建时间</dt>
                    <dd className="min-w-0 flex-1 tabular-nums text-foreground-secondary">{fmtTime(selected.createdAt)}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-16 shrink-0 text-muted-foreground">更新时间</dt>
                    <dd className="min-w-0 flex-1 tabular-nums text-foreground-secondary">{fmtTime(selected.updatedAt)}</dd>
                  </div>
                  {selected.branchName && (
                    <div className="flex gap-2">
                      <dt className="w-16 shrink-0 text-muted-foreground">分支</dt>
                      <dd className="min-w-0 flex-1 truncate text-foreground-secondary">{selected.branchName}</dd>
                    </div>
                  )}
                  {selected.isolation && (
                    <div className="flex gap-2">
                      <dt className="w-16 shrink-0 text-muted-foreground">隔离</dt>
                      <dd className="min-w-0 flex-1 truncate text-foreground-secondary">{selected.isolation}</dd>
                    </div>
                  )}
                </dl>
                {(selected.branchName || events.some((ev) => String(ev.event.type ?? "").startsWith("git.") || String(ev.event.type ?? "") === "collab.changed")) && (
                  <div className="mt-2.5 rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px]">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-medium text-foreground">Git 协同同步摘要（只读）</span>
                      <span className="text-muted-foreground">云端历史页不提供提交 / 合并 / 推送 / 审批按钮</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-foreground-secondary">
                      {selected.branchName && (
                        <span>
                          任务分支：<code className="font-mono text-foreground">{selected.branchName}</code>
                        </span>
                      )}
                      {(() => {
                        const gitEvents = events.filter(
                          (ev) => String(ev.event.type ?? "") === "git.operation" || String(ev.event.type ?? "") === "git.changed"
                        );
                        const latest = gitEvents.at(-1);
                        if (!latest) return null;
                        const action = scalarText(latest.event.action) ?? scalarText(latest.event.kind) ?? "变更";
                        const state = scalarText(latest.event.state) ?? "已记录";
                        return (
                          <span>
                            最近回执：{action} · {state}（{fmtTime(latest.createdAt)}）
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                )}
              </Section>

              <Section
                title="轮次"
                count={detail?.rounds.length ?? 0}
                action={
                  detailError ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => selected && void loadDetail(selected)}
                      className="h-6 gap-1 px-1.5 text-[11px]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      重试
                    </Button>
                  ) : undefined
                }
              >
                {detailLoading && !detail && (
                  <p className="flex items-center gap-1.5 text-caption text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    正在加载任务详情
                  </p>
                )}
                {detailError && (
                  <p role="alert" className="text-caption text-[color:var(--danger-fg)]">
                    {detailError}
                  </p>
                )}
                {detail && detail.rounds.length === 0 && (
                  <p className="text-caption text-muted-foreground">这个任务还没有同步轮次记录。</p>
                )}
                {detail && detail.rounds.length > 0 && (
                  <ul className="space-y-1.5">
                    {detail.rounds.map((round) => (
                      <RoundItem key={round.round} round={round} />
                    ))}
                  </ul>
                )}
              </Section>

              <Section title="追问" count={detail?.followUps.length ?? 0}>
                {detail && detail.followUps.length === 0 && (
                  <p className="text-caption text-muted-foreground">没有追问记录。</p>
                )}
                {detail && detail.followUps.length > 0 && (
                  <ul className="space-y-1.5">
                    {detail.followUps.map((item) => (
                      <FollowUpItem key={item.id} item={item} />
                    ))}
                  </ul>
                )}
                {!detail && !detailLoading && !detailError && (
                  <p className="text-caption text-muted-foreground">暂未加载。</p>
                )}
              </Section>

              <Section
                title="审批"
                count={detail?.approvals.length ?? 0}
                action={
                  <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                }
              >
                {detail && detail.approvals.length === 0 && (
                  <p className="text-caption text-muted-foreground">这个任务没有审批记录。</p>
                )}
                {detail && detail.approvals.length > 0 && (
                  <ul className="space-y-1.5">
                    {detail.approvals.map((item) => (
                      <ApprovalItem key={item.id} item={item} />
                    ))}
                  </ul>
                )}
                {!detail && !detailLoading && !detailError && (
                  <p className="text-caption text-muted-foreground">暂未加载。</p>
                )}
              </Section>

              <Section
                title="事件时间线"
                count={events.length}
                action={
                  eventsError ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => selected && void loadEvents(selected)}
                      className="h-6 gap-1 px-1.5 text-[11px]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      重试
                    </Button>
                  ) : undefined
                }
              >
                {eventsError && (
                  <p role="alert" className="mb-1.5 text-caption text-[color:var(--danger-fg)]">
                    {eventsError}
                  </p>
                )}
                {eventsLoading && events.length === 0 && (
                  <p className="flex items-center gap-1.5 text-caption text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    正在加载事件
                  </p>
                )}
                {!eventsLoading && !eventsError && events.length === 0 && (
                  <p className="text-caption text-muted-foreground">还没有同步事件。</p>
                )}
                {events.length > 0 && (
                  <>
                    {eventsHasMore && nextBeforeSeq != null && (
                      <button
                        type="button"
                        disabled={eventsLoadingMore}
                        onClick={() => void loadEarlierEvents()}
                        className="mb-2 flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-border text-[11px] text-muted-foreground transition-colors hover:bg-surface hover:text-foreground disabled:opacity-60"
                      >
                        {eventsLoadingMore ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <ChevronDown className="h-3 w-3 rotate-180" aria-hidden="true" />
                        )}
                        加载更早事件
                      </button>
                    )}
                    <ol className="space-y-1.5">
                      {events.map((record) => (
                        <li key={record.seq} className="flex gap-2 text-[11px]">
                          <span className="w-12 shrink-0 tabular-nums text-muted-foreground">#{record.seq}</span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span className="break-words text-foreground-secondary">
                                {describeTaskEvent(record.event)}
                              </span>
                              <span className="text-muted-foreground">{fmtTime(record.createdAt)}</span>
                            </div>
                            <JsonDetails label="查看事件 JSON" value={record.event} />
                          </div>
                        </li>
                      ))}
                    </ol>
                  </>
                )}
              </Section>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
