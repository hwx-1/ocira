import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CircleAlert, Crosshair, GitFork, Maximize, Minus, PencilLine, Plus, RotateCcw, Sparkles
} from "lucide-react";
import { ChoiceField } from "../Controls";
import { clampGraphZoom } from "./execution-controls";
import { workflowLayout } from "./workflow-layout";
import type { WorkflowCommands } from "./workflow-commands";
import { AgentName, SkipButton, StepGlyph, StepState } from "./WorkflowParts";
import { elapsed, ordinal, primaryStep, stepSummary, type WorkflowView } from "./workflow-view";
import type { VisualNodeItem, VisualOverview, VisualStage } from "./agent-visual-model";

interface Props {
  floating?: boolean;
  commands: WorkflowCommands;
  stages: VisualStage[];
  overview: VisualOverview;
  view: WorkflowView;
  now: number;
  rounds: number[];
  selectedNodeId?: string;
  onRound: (round: number) => void;
  onSelectNode: (id: string, edit?: boolean) => void;
  onClear: () => void;
}

function Step({ item, selected, floating, overview, commands, view, onSelectNode, now }: Pick<Props,
  "floating" | "commands" | "overview" | "onSelectNode" | "view" | "now"> & { item: VisualNodeItem; selected: boolean }) {
  const action = view.actionFor(item);
  const editLabel = action === "retry" ? "修改并重试" : "修改步骤";
  const detail = view.skipFor(item) === "unskip" ? "轮到这一步时会直接跳过" : stepSummary(item, overview.nodeMap);
  const { node } = item;
  return <>
    <button type="button" data-execution-node={item.nodeId} className="oc-flow-content" aria-pressed={selected}
      onClick={() => onSelectNode(item.nodeId)} title={item.title + "\n" + detail}>
      <span className="oc-flow-state">
        {floating ? <AgentName item={item} /> : <>
          <StepGlyph item={item} />
          <span className="oc-flow-index">{ordinal(view.positions.get(item.nodeId)!)}</span>
        </>}
        {node.revision?.state === "applied" && <span className="oc-flow-updated">v{node.revision.revision + 1}</span>}
        <StepState item={item} view={view} />
      </span>
      <b className="oc-flow-title">{item.title}</b>
      <span className="oc-flow-activity">{detail}</span>
      {!floating && <span className="oc-flow-meta">
        <AgentName item={item} />
        <time>{elapsed(node.startedAt, node.completedAt ?? (view.live ? now : undefined))}</time>
      </span>}
    </button>
    <SkipButton item={item} view={view} commands={commands} />
    {action && <button type="button" className="oc-flow-pencil" title={editLabel}
      aria-label={editLabel + " · " + item.title} onClick={() => onSelectNode(item.nodeId, true)}>
      {action === "retry" ? <RotateCcw size={14} /> : <PencilLine size={14} />}
    </button>}
  </>;
}

type Layout = ReturnType<typeof workflowLayout>;

function Wires({ layout, selected }: { layout: Layout; selected?: string }) {
  return <svg className="oc-flow-wires" width={layout.width} height={layout.height} aria-hidden>
    {layout.paths.map(({ edge, d, startX, startY, endX, endY, arrow }) => {
      const { node } = layout.slots.get(edge.to)!;
      const state = node.status === "failed" && !node.node.skipped ? "failed" :
        node.status === "pending" || node.node.skipped ? "pending" : edge.state;
      return <g key={edge.id} data-edge={edge.id} data-state={state}
        data-related={!selected || edge.from === selected || edge.to === selected}
        data-repair={node.node.repairOf === edge.from}>
        <path d={d} />
        {arrow && <path d={`M${arrow.x - 2} ${arrow.y - 3}l3 3 -3 3`} />}
        <circle cx={startX} cy={startY} r="3" />
        <circle cx={endX} cy={endY} r="3" />
      </g>;
    })}
  </svg>;
}

function Minimap({ layout, viewport, onPan }: {
  layout: Layout; viewport: React.RefObject<HTMLDivElement | null>; onPan: () => void;
}) {
  const [position, setPosition] = useState({ x: 0, y: 0, w: 100, h: 100 });
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const update = () => {
      const w = el.scrollWidth || 1, h = el.scrollHeight || 1;
      setPosition({ x: el.scrollLeft * 100 / w, y: el.scrollTop * 100 / h,
        w: Math.min(100, el.clientWidth * 100 / w), h: Math.min(100, el.clientHeight * 100 / h) });
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    el.addEventListener("scroll", update, { passive: true });
    return () => { observer?.disconnect(); el.removeEventListener("scroll", update); };
  }, [viewport]);
  const pan = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = viewport.current;
    if (!el) return;
    const rect = event.currentTarget.getBoundingClientRect();
    onPan();
    el.scrollLeft = (event.clientX - rect.left) / rect.width * el.scrollWidth - el.clientWidth / 2;
    el.scrollTop = (event.clientY - rect.top) / rect.height * el.scrollHeight - el.clientHeight / 2;
  };
  return <div className="oc-flow-map" title="拖动定位画布" aria-hidden
    onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); pan(event); }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pan(event); }}>
    <svg viewBox={`0 0 ${layout.width} ${layout.height}`} preserveAspectRatio="none">
      {layout.paths.map(({ d, edge }) => <path key={edge.id} d={d} />)}
      {[...layout.slots.values()].map(({ node, x, y }) =>
        <rect key={node.nodeId} data-state={node.status} x={x + 16} y={y + 25} width={layout.nodeWidth - 32} height={layout.nodeHeight - 50} rx="16" />)}
    </svg>
    <i style={{ left: position.x + "%", top: position.y + "%", width: position.w + "%", height: position.h + "%" }} />
  </div>;
}

/** The graph owns pan and zoom. Stream updates never scroll the conversation
 * or steal keyboard focus, and manual navigation suspends auto-follow. */
export function WorkflowCanvas({ floating = false, stages, overview, commands, view, now, rounds, onRound, selectedNodeId, onSelectNode, onClear }: Props) {
  const layout = useMemo(() => workflowLayout(stages, overview.edges, floating), [stages, overview.edges, floating]);
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState<number | "fit" | "auto">("auto");
  const [following, setFollowing] = useState(true);
  const drag = useRef<{ x: number; y: number; pointer: number; left: number; top: number } | null>(null);
  const current = primaryStep(stages.flatMap(stage => stage.nodes));
  const selected = selectedNodeId ? layout.slots.get(selectedNodeId) : undefined;
  const focus = selected?.node ?? current;
  const slot = focus && layout.slots.get(focus.nodeId);
  const compact = floating || (size.height < 392 && size.width >= 660);
  const paddingTop = floating ? 6 : compact ? 10 : 68;
  const paddingBottom = floating ? 4 : compact ? 54 : 74;
  const available = size.height - paddingTop - paddingBottom;
  const fit = size.width && size.height && layout.width
    ? Math.min(1, size.width / layout.width, Math.max(80, available) / layout.height) : 1;
  const minZoom = floating ? Math.max(.68, Math.min(.86, available / layout.nodeHeight)) : compact ? .6 : .65;
  const zoom = typeof scale === "number" ? scale : scale === "fit" ? fit : Math.max(minZoom, fit);
  // Reserve extra room for the bottom controls when there is space. Do not
  // push a tall graph under the round picker in shorter windows.
  const lift = compact ? 0 : Math.max(0, Math.min(22, (available - layout.height * zoom) / 2));
  const changeZoom = (value: number) => setScale(clampGraphZoom(value));

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [Boolean(stages.length)]);

  const locate = () => {
    const el = viewport.current;
    if (!el || !slot) return;
    el.scrollLeft = (slot.x + layout.nodeWidth / 2) * zoom - el.clientWidth / 2;
    el.scrollTop = (slot.y + layout.nodeHeight / 2) * zoom - available / 2;
  };
  useLayoutEffect(() => {
    if (following || selectedNodeId) locate();
  }, [slot?.x, slot?.y, selectedNodeId, size.width, size.height, zoom, following]);

  if (!stages.length) return <div className="oc-flow-empty">
    <CircleAlert size={18} aria-hidden /> 当前筛选条件下没有匹配的步骤
    <button type="button" className="oc-flow-link" onClick={onClear}>清除筛选</button>
  </div>;

  return <div className="oc-flow-canvas" data-compact={compact}>
    {!floating && <div className="oc-flow-origin">
      <Sparkles size={15} aria-hidden /><span>{view.sourceLabel}</span>
      {rounds.length > 1 ? <ChoiceField aria-label="筛选执行轮次" value={String(view.round)} className="oc-flow-round-picker"
        options={rounds.map(round => [String(round), "第 " + round + " 轮"] as const)} onChange={id => onRound(Number(id))} />
        : <span>第 {view.round} 轮</span>}
    </div>}
    <div ref={viewport} className="oc-flow-viewport" tabIndex={0} role="region" aria-label="工作流画布"
      onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "+" || event.key === "=") changeZoom(zoom + .1);
        else if (event.key === "-") changeZoom(zoom - .1);
        else if (event.key === "0") setScale("fit");
        else if (event.key.startsWith("Arrow")) { setFollowing(false); return; }
        else return;
        event.preventDefault();
      }}
      onWheel={() => setFollowing(false)}
      onPointerDown={event => {
        const el = event.currentTarget;
        if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
        if (event.pointerType === "touch") { setFollowing(false); return; }
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop };
        el.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const from = drag.current;
        if (!from || from.pointer !== event.pointerId) return;
        setFollowing(false);
        event.currentTarget.scrollLeft = from.left + from.x - event.clientX;
        event.currentTarget.scrollTop = from.top + from.y - event.clientY;
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <div className="oc-flow-space" style={{ width: Math.ceil(layout.width * zoom),
        height: Math.ceil(layout.height * zoom) + paddingTop + paddingBottom, paddingTop, paddingBottom }}>
        <div className="oc-flow-scale" style={{ width: layout.width * zoom, height: layout.height * zoom, top: -lift }}>
          <div className="oc-flow-graph" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
            {layout.groups.map(({ left, top, width, height, count }) =>
              <div key={left} className="oc-flow-branch" style={{ left, top, width, height }}>
                <GitFork size={15} aria-hidden /><span>并行执行</span><span>{count} 条分支</span>
              </div>)}
            <Wires layout={layout} selected={selectedNodeId} />
            {[...layout.slots.values()].map(({ node, x, y }) => (
              <div key={node.nodeId} className="oc-flow-step" data-state={view.recovered(node) ? "completed" :
                node.node.skippedByUser ? "skipped" : node.status}
                data-selected={(floating ? selectedNodeId : focus?.nodeId) === node.nodeId}
                style={{ left: x, top: y, width: layout.nodeWidth, height: layout.nodeHeight }}>
                <Step item={node} floating={floating} commands={commands} selected={selectedNodeId === node.nodeId} overview={overview}
                  view={view} now={now} onSelectNode={onSelectNode} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
    <div className="oc-flow-controls">
      <div>
        <button type="button" aria-label="缩小图谱" title="缩小 (-)" disabled={zoom <= .4}
          onClick={() => changeZoom(zoom - .1)}><Minus size={16} /></button>
        <button type="button" title="重置缩放" onClick={() => setScale(1)}>{Math.round(zoom * 100)}%</button>
        <button type="button" aria-label="放大图谱" title="放大 (+)" disabled={zoom >= 1.6}
          onClick={() => changeZoom(zoom + .1)}><Plus size={16} /></button>
        <button type="button" aria-label="适应画布" title="适应画布 (0)" onClick={() => setScale("fit")}><Maximize size={15} /></button>
      </div>
      <button type="button" title="定位并跟随当前步骤" aria-label="定位当前" aria-pressed={following} onClick={() => {
        setFollowing(true);
        if (zoom < .65) setScale(1);
        locate();
      }}><Crosshair size={16} />定位当前</button>
    </div>
    {!floating && layout.slots.size > 1 && <Minimap layout={layout} viewport={viewport} onPan={() => setFollowing(false)} />}
  </div>;
}
