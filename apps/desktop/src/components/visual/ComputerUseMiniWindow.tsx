import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleX,
  ExternalLink,
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Monitor,
  MousePointerClick,
  RefreshCw,
  ShieldAlert,
  X
} from "lucide-react";
import {
  relativeTime,
  type ApprovalItem,
  type ComputerActionEntry,
  type ComputerFrameSnapshot
} from "../../lib/workspace-types";

export interface ComputerUseMiniWindowProps {
  actions: ComputerActionEntry[];
  latestFrame: ComputerFrameSnapshot | null;
  pendingApprovals: ApprovalItem[];
  approvalBusy?: Record<string, "approve" | "reject">;
  onResolve?: (approvalId: string, approved: boolean, feedback?: string) => void;
  onRefreshFrame: () => Promise<unknown>;
  onOpenTask?: (taskId: string) => void;
  /** 外部手动唤起小窗（例如点击编程视图顶栏按钮） */
  openNonce?: number;
}

type WindowMode = "normal" | "expanded" | "minimized" | "closed";

/** 将 macOS bundle id（如 com.apple.Safari）美化为短应用名 */
export function formatAppLabel(bundleId: string): string {
  const trimmed = bundleId.trim();
  if (!trimmed) return "桌面";
  const parts = trimmed.split(".");
  return parts[parts.length - 1] || trimmed;
}

/** 格式化动作类型中文名 */
export function formatActionLabel(actionType: string): string {
  switch (actionType) {
    case "computer.screenshot":
      return "截屏观察";
    case "computer.click":
      return "鼠标点击";
    case "computer.type":
      return "输入文本";
    case "computer.keys":
      return "发送按键";
    case "computer.scroll":
      return "页面滚动";
    default:
      return "桌面操控";
  }
}

/** 将按键串（如 cmd+shift+p）拆成键帽显示 */
function formatKeyCaps(keys: string): string[] {
  const MAP: Record<string, string> = {
    cmd: "⌘",
    command: "⌘",
    meta: "⌘",
    ctrl: "⌃",
    control: "⌃",
    alt: "⌥",
    option: "⌥",
    shift: "⇧",
    return: "↵",
    enter: "↵",
    escape: "Esc",
    tab: "⇥",
    space: "Space",
    delete: "⌫",
    up: "↑",
    down: "↓",
    left: "←",
    right: "→"
  };
  return keys
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => MAP[p.toLowerCase()] ?? p.toUpperCase());
}

/**
 * Codex 风格电脑操控小窗可视化（Picture-in-Picture）：
 * - 当检测到 computer.* 动作或审批时自动在右下角弹出（支持自由拖拽、放大、最小化为胶囊或关闭）；
 * - 实时渲染桌面画面，并在画面上叠加点击准星/波纹、输入文本 HUD、按键键帽与滚动方向；
 * - 待审批时支持直接在小窗内一键允许或拒绝，并可回看近期操控步骤。
 */
export function ComputerUseMiniWindow({
  actions,
  latestFrame,
  pendingApprovals,
  approvalBusy,
  onResolve,
  onRefreshFrame,
  onOpenTask,
  openNonce = 0
}: ComputerUseMiniWindowProps) {
  const computerApprovals = useMemo(
    () => pendingApprovals.filter((a) => a.actionType.startsWith("computer.")),
    [pendingApprovals]
  );

  const hasActivity = actions.length > 0 || computerApprovals.length > 0 || Boolean(latestFrame);
  const [mode, setMode] = useState<WindowMode>(() => (hasActivity ? "normal" : "closed"));
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  // 拖拽偏移量（相对于右下角初始锚点）
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const lastSeenKeyRef = useRef<string>("");

  const latestAction = actions[actions.length - 1] ?? null;

  // 有新的电脑操控动作或待审批请求到达时，自动唤起小窗并切回最新动作
  useEffect(() => {
    const key = `${latestAction?.actionId ?? ""}:${latestAction?.status ?? ""}:${computerApprovals.map((a) => a.approvalId).join(",")}`;
    if (!hasActivity || key === lastSeenKeyRef.current) return;
    lastSeenKeyRef.current = key;
    setSelectedActionId(null);
    setMode((prev) => (prev === "closed" ? "normal" : prev));
  }, [hasActivity, latestAction?.actionId, latestAction?.status, computerApprovals]);

  // 外部手动唤起
  useEffect(() => {
    if (openNonce > 0) {
      setMode((prev) => (prev === "expanded" ? "expanded" : "normal"));
    }
  }, [openNonce]);

  const activeAction = useMemo(() => {
    if (selectedActionId) {
      const found = actions.find((a) => a.actionId === selectedActionId);
      if (found) return found;
    }
    return latestAction;
  }, [actions, selectedActionId, latestAction]);

  // 优先展示选中动作自带的截图，否则回退到最近一帧画面
  const displayFrameUrl = activeAction?.screenshotDataUrl ?? latestFrame?.dataUrl ?? null;
  const logicalWidth = activeAction?.logicalWidth ?? latestFrame?.logicalWidth ?? 1440;
  const logicalHeight = activeAction?.logicalHeight ?? latestFrame?.logicalHeight ?? 900;
  const frontApp = activeAction?.frontApp || latestFrame?.frontApp || "";

  const isRunning = activeAction?.status === "running";
  const isWaiting = computerApprovals.length > 0 || activeAction?.status === "awaiting_approval";
  const isFailed = activeAction?.status === "failed";
  const primaryApproval = computerApprovals[0] ?? null;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefreshFrame();
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: offset.x, origY: offset.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const maxLeft = typeof window !== "undefined" ? -(window.innerWidth - 220) : -900;
    const maxUp = typeof window !== "undefined" ? -(window.innerHeight - 160) : -600;
    setOffset({
      x: Math.min(20, Math.max(maxLeft, drag.origX + dx)),
      y: Math.min(20, Math.max(maxUp, drag.origY + dy))
    });
  };

  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  if (mode === "closed" || !hasActivity) return null;

  // 最小化态：右下角紧凑悬浮胶囊
  if (mode === "minimized") {
    return (
      <div
        className="fixed right-5 bottom-5 z-40"
        style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
      >
        <button
          type="button"
          onClick={() => setMode("normal")}
          className={`flex items-center gap-2 rounded-full border px-3.5 py-2 text-[12px] font-medium shadow-lg transition-transform hover:scale-[1.02] ${
            isWaiting
              ? "border-amber-border bg-amber-bg text-amber"
              : "border-line-strong bg-surface text-fg"
          }`}
          title="展开电脑操控小窗"
        >
          <span className="relative flex h-2 w-2 shrink-0">
            {(isRunning || isWaiting) && (
              <span
                className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${
                  isWaiting ? "bg-amber" : "bg-blue"
                }`}
              />
            )}
            <span
              className={`relative inline-flex h-2 w-2 rounded-full ${
                isWaiting ? "bg-amber" : isRunning ? "bg-blue" : isFailed ? "bg-red" : "bg-green"
              }`}
            />
          </span>
          <Monitor size={13} className="shrink-0" />
          <span>电脑操控</span>
          {frontApp && <span className="text-[11px] opacity-75">{formatAppLabel(frontApp)}</span>}
          {activeAction && (
            <span className="max-w-[140px] truncate text-[11px] opacity-80">
              · {formatActionLabel(activeAction.actionType)}
            </span>
          )}
          {computerApprovals.length > 0 && (
            <span className="rounded-full bg-amber px-1.5 py-0.5 text-[10px] font-semibold text-white">
              待审批 {computerApprovals.length}
            </span>
          )}
        </button>
      </div>
    );
  }

  // 计算点击坐标在预览图中的百分比位置
  const clickPos =
    activeAction?.actionType === "computer.click" &&
    typeof activeAction.x === "number" &&
    typeof activeAction.y === "number" &&
    logicalWidth > 0 &&
    logicalHeight > 0
      ? {
          leftPct: Math.min(98, Math.max(2, (activeAction.x / logicalWidth) * 100)),
          topPct: Math.min(98, Math.max(2, (activeAction.y / logicalHeight) * 100))
        }
      : null;

  const isExpanded = mode === "expanded";
  const widthClass = isExpanded ? "w-[660px] max-w-[calc(100vw-40px)]" : "w-[360px] max-w-[calc(100vw-32px)]";

  return (
    <section
      className={`fixed right-5 bottom-5 z-40 flex flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-[0_14px_40px_rgba(0,0,0,0.18)] ${widthClass}`}
      style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
      aria-label="电脑操控实时小窗"
    >
      {/* 顶栏（支持拖拽移动小窗位置） */}
      <div
        className="flex cursor-grab items-center gap-2 border-b border-line bg-subtle/80 px-3 py-2 select-none active:cursor-grabbing"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
      >
        <span className="relative flex h-2 w-2 shrink-0">
          {(isRunning || isWaiting) && (
            <span
              className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${
                isWaiting ? "bg-amber" : "bg-blue"
              }`}
            />
          )}
          <span
            className={`relative inline-flex h-2 w-2 rounded-full ${
              isWaiting ? "bg-amber" : isRunning ? "bg-blue" : isFailed ? "bg-red" : "bg-green"
            }`}
          />
        </span>

        <Monitor size={13} className="shrink-0 text-fg-muted" />
        <span className="text-[12px] font-semibold text-fg">电脑操控</span>

        {frontApp && (
          <span
            className="max-w-[110px] truncate rounded-full border border-line bg-surface px-2 py-0.5 text-[10.5px] text-fg-muted"
            title={frontApp}
          >
            {formatAppLabel(frontApp)}
          </span>
        )}

        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
            isWaiting
              ? "bg-amber-bg text-amber"
              : isRunning
                ? "bg-blue/10 text-blue"
                : isFailed
                  ? "bg-red-bg text-red"
                  : "bg-green-bg text-green"
          }`}
        >
          {isWaiting ? "待审批" : isRunning ? "操控中" : isFailed ? "已中止" : "实时画面"}
        </span>

        <div className="flex-1" />

        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40"
          title="立即截取当前画面"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
        </button>
        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title={isExpanded ? "还原小窗" : "放大预览"}
          onClick={() => setMode(isExpanded ? "normal" : "expanded")}
        >
          {isExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
        </button>
        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="最小化为悬浮胶囊"
          onClick={() => setMode("minimized")}
        >
          <Minus size={12} />
        </button>
        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          title="关闭小窗（下次电脑操控时自动恢复）"
          onClick={() => setMode("closed")}
        >
          <X size={12} />
        </button>
      </div>

      {/* 屏幕实时预览视口 */}
      <div className="relative aspect-[16/10] w-full overflow-hidden bg-[#111318]">
        {displayFrameUrl ? (
          <img
            src={displayFrameUrl}
            alt="电脑操控实时画面"
            className="h-full w-full object-contain select-none"
            draggable={false}
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center text-white/75">
            <Monitor size={24} className="opacity-60" />
            <div className="text-[12px] font-medium">
              {isWaiting ? "等待确认后执行电脑操控" : "等待屏幕画面帧…"}
            </div>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] text-white hover:bg-white/20 disabled:opacity-50"
            >
              {refreshing ? <Loader2 size={11} className="animate-spin" /> : <Camera size={11} />}
              <span>抓取当前画面</span>
            </button>
          </div>
        )}

        {/* 点击坐标准星与波纹叠加层 */}
        {clickPos && (
          <div
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: `${clickPos.leftPct}%`, top: `${clickPos.topPct}%` }}
          >
            <span className="absolute -inset-3 animate-ping rounded-full bg-blue/40" />
            <span className="relative flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-blue/90 shadow-md">
              <span className="h-1.5 w-1.5 rounded-full bg-white" />
            </span>
            <span className="absolute top-6 left-1/2 -translate-x-1/2 rounded-full bg-black/80 px-2 py-0.5 font-code text-[10px] whitespace-nowrap text-white shadow">
              ({Math.round(activeAction!.x!)}, {Math.round(activeAction!.y!)})
            </span>
          </div>
        )}

        {/* 底部实时动作 HUD 浮条 */}
        {activeAction && (
          <div className="pointer-events-none absolute right-2.5 bottom-2.5 left-2.5 flex items-center gap-2 rounded-xl bg-black/75 px-2.5 py-1.5 text-[11px] text-white backdrop-blur-md">
            <span className="shrink-0">
              {activeAction.actionType === "computer.click" ? (
                <MousePointerClick size={12} className="text-sky-300" />
              ) : activeAction.actionType === "computer.type" || activeAction.actionType === "computer.keys" ? (
                <Keyboard size={12} className="text-amber-300" />
              ) : activeAction.actionType === "computer.scroll" ? (
                activeAction.direction === "up" ? (
                  <ArrowUp size={12} className="text-emerald-300" />
                ) : (
                  <ArrowDown size={12} className="text-emerald-300" />
                )
              ) : (
                <Camera size={12} className="text-sky-300" />
              )}
            </span>

            {activeAction.actionType === "computer.keys" && activeAction.keys ? (
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                <span className="shrink-0 text-white/75">按键</span>
                {formatKeyCaps(activeAction.keys).map((cap, idx) => (
                  <kbd
                    key={`${cap}_${idx}`}
                    className="rounded border border-white/25 bg-white/15 px-1.5 py-0.5 font-code text-[10px] text-white"
                  >
                    {cap}
                  </kbd>
                ))}
              </div>
            ) : activeAction.actionType === "computer.type" && activeAction.text ? (
              <span className="min-w-0 flex-1 truncate">
                输入：<code className="font-code text-amber-200">{activeAction.text}</code>
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate">{activeAction.summary || formatActionLabel(activeAction.actionType)}</span>
            )}

            <span className="shrink-0 text-[10px] text-white/65">
              {relativeTime(activeAction.timestamp)}
            </span>
          </div>
        )}
      </div>

      {/* 刷新错误提示 */}
      {refreshError && (
        <div className="border-t border-red/20 bg-red-bg px-3 py-1.5 text-[11px] text-red">
          {refreshError}
        </div>
      )}

      {/* 待人工审批快捷条：直接在小窗内允许或拒绝 */}
      {primaryApproval && onResolve && (
        <div className="border-t border-amber-border bg-amber-bg px-3 py-2">
          <div className="flex items-start gap-1.5 text-[11.5px] text-amber">
            <ShieldAlert size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 leading-[1.45] font-medium">{primaryApproval.summary}</span>
          </div>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              disabled={Boolean(approvalBusy?.[primaryApproval.approvalId])}
              onClick={() => onResolve(primaryApproval.approvalId, true)}
              className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
            >
              {approvalBusy?.[primaryApproval.approvalId] === "approve" ? (
                <Loader2 size={11} className="animate-spin" />
              ) : (
                <Check size={11} />
              )}
              <span>允许执行</span>
            </button>
            <button
              type="button"
              disabled={Boolean(approvalBusy?.[primaryApproval.approvalId])}
              onClick={() => onResolve(primaryApproval.approvalId, false)}
              className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-3 py-1 text-[11px] font-medium text-red hover:bg-red-bg disabled:opacity-50"
            >
              {approvalBusy?.[primaryApproval.approvalId] === "reject" ? (
                <Loader2 size={11} className="animate-spin" />
              ) : (
                <X size={11} />
              )}
              <span>拒绝</span>
            </button>
            {computerApprovals.length > 1 && (
              <span className="ml-auto text-[10.5px] text-amber">另有 {computerApprovals.length - 1} 项待审</span>
            )}
          </div>
        </div>
      )}

      {/* 底部动作记录栏（可展开回看每一步截图与坐标） */}
      <div className="border-t border-line bg-surface px-3 py-2">
        <div className="flex items-center gap-2 text-[11px]">
          <button
            type="button"
            className="inline-flex items-center gap-1 font-medium text-fg-muted hover:text-fg"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <span>操控轨迹（{actions.length}）</span>
            {historyOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          {selectedActionId && (
            <button
              type="button"
              className="rounded-full bg-active px-2 py-0.5 text-[10.5px] text-fg-muted hover:text-fg"
              onClick={() => setSelectedActionId(null)}
            >
              回到最新
            </button>
          )}
          <div className="flex-1" />
          {activeAction?.taskId && onOpenTask && (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[11px] text-fg-muted hover:text-fg"
              onClick={() => onOpenTask(activeAction.taskId)}
            >
              <span>查看任务</span>
              <ExternalLink size={10} />
            </button>
          )}
        </div>

        {activeAction?.description && (
          <p className="m-0 mt-1.5 line-clamp-2 rounded-lg bg-subtle px-2 py-1.5 text-[11px] leading-[1.5] text-fg-muted">
            {activeAction.description}
          </p>
        )}

        {historyOpen && actions.length > 0 && (
          <div className="mt-2 flex max-h-[156px] flex-col gap-1 overflow-y-auto pr-0.5">
            {[...actions].reverse().map((act) => {
              const isSelected = activeAction?.actionId === act.actionId;
              return (
                <button
                  key={act.actionId}
                  type="button"
                  onClick={() => setSelectedActionId(act.actionId)}
                  className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-[11px] transition-colors ${
                    isSelected
                      ? "border-accent/40 bg-active/70 text-fg"
                      : "border-transparent bg-subtle/50 text-fg-muted hover:bg-hover"
                  }`}
                >
                  <span className="shrink-0">
                    {act.status === "running" ? (
                      <Loader2 size={11} className="animate-spin text-blue" />
                    ) : act.status === "awaiting_approval" ? (
                      <ShieldAlert size={11} className="text-amber" />
                    ) : act.status === "failed" ? (
                      <CircleX size={11} className="text-red" />
                    ) : (
                      <CheckCircle2 size={11} className="text-green" />
                    )}
                  </span>
                  <span className="shrink-0 font-medium text-fg">{formatActionLabel(act.actionType)}</span>
                  <span className="min-w-0 flex-1 truncate text-fg-faint">{act.summary}</span>
                  <span className="shrink-0 text-[10px] text-fg-faint">{relativeTime(act.timestamp)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
