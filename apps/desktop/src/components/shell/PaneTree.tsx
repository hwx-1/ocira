import React, { lazy, useRef } from "react";
import { Columns2, Rows2, X } from "lucide-react";
import { useShell, type SplitNode } from "../../store/shell";
import type { TaskSummary } from "../../lib/workspace-types";
import { DeferredWorkspaceView } from "../DeferredWorkspaceView";

const BrowserPane = lazy(() => import("./BrowserPane").then(m => ({ default: m.BrowserPane })));
const DiffPane = lazy(() => import("./DiffPane").then(m => ({ default: m.DiffPane })));
const EditorPane = lazy(() => import("./EditorPane").then(m => ({ default: m.EditorPane })));
const TerminalPane = lazy(() => import("./TerminalPane").then(m => ({ default: m.TerminalPane })));

interface PaneTreeProps {
  tabId: string;
  node: SplitNode;
  /** 所属标签是否可见：隐藏时终端不做 fit */
  visible: boolean;
  /** 任务摘要：变更审阅 pane 用它判断状态 */
  tasks: TaskSummary[];
}

/** 可拖拽分隔条：只调整相邻两块的比例，最小占比 12% */
function Divider({
  tabId,
  splitId,
  direction,
  index,
  sizes
}: {
  tabId: string;
  splitId: string;
  direction: "row" | "column";
  index: number;
  sizes: number[];
}) {
  const drag = useRef<{ start: number; total: number; base: number[] } | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const parent = e.currentTarget.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    drag.current = {
      start: direction === "row" ? e.clientX : e.clientY,
      total: (direction === "row" ? rect.width : rect.height) || 1,
      base: sizes
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    const current = direction === "row" ? e.clientX : e.clientY;
    const delta = ((current - state.start) / state.total) * 100;
    const next = [...state.base];
    const pair = next[index] + next[index + 1];
    const first = Math.min(Math.max(next[index] + delta, 12), pair - 12);
    next[index] = first;
    next[index + 1] = pair - first;
    useShell.getState().setSizes(tabId, splitId, next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      className={
        direction === "row"
          ? "w-1 shrink-0 cursor-col-resize bg-line hover:bg-amber-border"
          : "h-1 shrink-0 cursor-row-resize bg-line hover:bg-amber-border"
      }
    />
  );
}

function PaneHeader({ paneId }: { paneId: string }) {
  const pane = useShell((state) => state.panes[paneId]);
  const focused = useShell((state) => state.focusedPaneId === paneId);
  const splitPane = useShell((state) => state.splitPane);
  const closePane = useShell((state) => state.closePane);
  if (!pane) return null;

  return (
    <div
      className={`flex h-7 shrink-0 items-center gap-1 border-b border-line px-2 text-[11px] ${
        focused ? "bg-active text-fg" : "bg-subtle text-fg-muted"
      }`}
    >
      <span className="min-w-0 flex-1 truncate" title={pane.filePath ?? pane.cwd ?? pane.title}>
        {pane.title}
        {pane.cwd ? <span className="ml-1 text-fg-faint">{pane.cwd}</span> : null}
      </span>
      <button
        type="button"
        className="rounded p-0.5 hover:bg-hover"
        title="向右分屏（拆出一个终端）"
        onClick={() => splitPane(paneId, "row")}
      >
        <Columns2 size={12} />
      </button>
      <button
        type="button"
        className="rounded p-0.5 hover:bg-hover"
        title="向下分屏（拆出一个终端）"
        onClick={() => splitPane(paneId, "column")}
      >
        <Rows2 size={12} />
      </button>
      <button type="button" className="rounded p-0.5 hover:bg-hover" title="关闭该 pane" onClick={() => closePane(paneId)}>
        <X size={12} />
      </button>
    </div>
  );
}

function PaneBody({ paneId, visible, tasks }: { paneId: string; visible: boolean; tasks: TaskSummary[] }) {
  const pane = useShell((state) => state.panes[paneId]);
  if (!pane) return null;
  if (pane.kind === "editor") return <DeferredWorkspaceView><EditorPane paneId={paneId} filePath={pane.filePath} visible={visible} /></DeferredWorkspaceView>;
  if (pane.kind === "browser") return <DeferredWorkspaceView><BrowserPane paneId={paneId} url={pane.url} visible={visible} /></DeferredWorkspaceView>;
  if (pane.kind === "diff") {
    return <DeferredWorkspaceView><DiffPane paneId={paneId} taskId={pane.taskId} task={tasks.find((task) => task.id === pane.taskId)} visible={visible} /></DeferredWorkspaceView>;
  }
  return <DeferredWorkspaceView><TerminalPane paneId={paneId} cwd={pane.cwd} visible={visible} /></DeferredWorkspaceView>;
}

/** 递归渲染分屏树：叶子按 kind 渲染终端 / 编辑器 / 变更审阅，分割节点按 sizes 分配比例 */
export function PaneTree({ tabId, node, visible, tasks }: PaneTreeProps) {
  const setFocusedPane = useShell((state) => state.setFocusedPane);

  if (node.type === "pane") {
    return (
      <div className="flex h-full w-full min-h-0 min-w-0 flex-col" onMouseDown={() => setFocusedPane(node.paneId)}>
        <PaneHeader paneId={node.paneId} />
        <div className="min-h-0 flex-1">
          <PaneBody paneId={node.paneId} visible={visible} tasks={tasks} />
        </div>
      </div>
    );
  }

  return (
    <div className={`flex h-full w-full min-h-0 min-w-0 ${node.direction === "row" ? "flex-row" : "flex-col"}`}>
      {node.children.map((child, index) => (
        <React.Fragment key={child.type === "pane" ? child.paneId : child.id}>
          <div className="min-h-0 min-w-0 overflow-hidden" style={{ flex: `${node.sizes[index] ?? 50} 1 0%` }}>
            <PaneTree tabId={tabId} node={child} visible={visible} tasks={tasks} />
          </div>
          {index < node.children.length - 1 && (
            <Divider tabId={tabId} splitId={node.id} direction={node.direction} index={index} sizes={node.sizes} />
          )}
        </React.Fragment>
      ))}
    </div>
  );
}
