import React, { useEffect, useState } from "react";
import {
  CheckCircle2, CircleAlert, CircleDashed, CirclePause, CircleX, ClipboardList, Clock3,
  CodeXml, Figma, FlaskConical, FolderOpen, Globe, History, Layers, Layout, LoaderCircle, MonitorCheck,
  Palette, Plug, ShieldAlert, SkipForward, UserRound, Wrench
} from "lucide-react";
import { ExecutionAvatar } from "./ExecutionAvatar";
import type { WorkflowCommands } from "./workflow-commands";
import type { VisualNodeItem } from "./agent-visual-model";
import { elapsed, type WorkflowView } from "./workflow-view";

export const flowStatuses = {
  completed: [CheckCircle2, "已完成"],
  failed: [CircleAlert, "失败"],
  skipped: [SkipForward, "已跳过"],
  running: [LoaderCircle, "执行中"],
  pending: [CircleDashed, "待执行"],
  unconfirmed: [CircleDashed, "未确认"],
  waiting_approval: [ShieldAlert, "待审批"],
  waiting_input: [UserRound, "等待你的回复"],
  attention: [CircleAlert, "等待处理"],
  paused: [CirclePause, "已暂停"],
  planning: [LoaderCircle, "正在规划"],
  queued: [Clock3, "排队中"],
  interrupted: [CirclePause, "已中断"],
  cancelled: [CircleX, "已取消"],
  history: [History, "历史记录"]
} as const;

export function StatusLabel({ state, caption, iconOnly = false }: {
  state: keyof typeof flowStatuses; caption?: string; iconOnly?: boolean;
}) {
  const [Icon, text] = flowStatuses[state];
  return <span className="oc-flow-status" data-tone={state} aria-label={iconOnly ? caption ?? text : undefined}>
    <Icon size={14} aria-hidden />{!iconOnly && (caption ?? text)}
  </span>;
}

function stepGlyph(item: VisualNodeItem) {
  const title = item.title;
  if (item.node.repairOf) return [Wrench, "teal"] as const;
  if (item.isVerificationStep || /测试|回归|校验|验收|test\b|verify/i.test(title)) return [FlaskConical, "plum"] as const;
  if (/figma/i.test(title)) return [Figma, "plum"] as const;
  if (/图层|layers?/i.test(title)) return [Layers, "blue"] as const;
  if (/设计|样式|原型|design/i.test(title)) return [Palette, "plum"] as const;
  if (/交付|预览|报告|汇总|归纳|交接|deliver/i.test(title)) return [MonitorCheck, "ink"] as const;
  if (/网页|浏览器|browser/i.test(title)) return [Globe, "blue"] as const;
  if (/接口|连接|调用|\bapi\b|\bmcp\b/i.test(title)) return [Plug, "teal"] as const;
  if (/页面|界面|布局|组件|UI|frontend/i.test(title)) return [Layout, "blue"] as const;
  if (/项目|文件|目录|读取|查看|仓库|依赖|路径|扫描|read/i.test(title)) return [FolderOpen, "teal"] as const;
  if (/实现|编写|重构|代码|修复|开发|build/i.test(title)) return [CodeXml, "blue"] as const;
  return [ClipboardList, "ink"] as const;
}

export function StepGlyph({ item, size = 15 }: { item: VisualNodeItem; size?: number }) {
  const [Icon, color] = stepGlyph(item);
  return <span className="oc-flow-glyph" data-color={color}><Icon size={size} aria-hidden /></span>;
}

export function AgentName({ item }: { item: VisualNodeItem }) {
  return <span className="oc-flow-who"><ExecutionAvatar id={item.expertId} size={17} />
    <span title={item.agentName}>{item.agentName}</span></span>;
}

export function StepState({ item, view, iconOnly }: { item: VisualNodeItem; view: WorkflowView; iconOnly?: boolean }) {
  const { node, status } = item;
  const state = view.recovered(item) ? "completed" : node.skippedByUser ? "skipped" : view.control?.paused && status === "running" ? "paused" :
    view.actionFor(item) === "retry" ? "attention" : status;
  const caption = view.recovered(item) ? "已修复" : node.skipped ? "已跳过" : view.skipFor(item) === "unskip" ? "将跳过" :
    node.autoSkipped && !node.recoveredBy ? "失败，已跳过" : state === "attention" ? "需处理" :
    state === "running" && node.attempt ? "重试中" : undefined;
  return <StatusLabel state={state} caption={caption} iconOnly={iconOnly} />;
}

export function SkipButton({ item, view, commands, className = "oc-flow-skip" }: {
  item: VisualNodeItem; view: WorkflowView; commands: WorkflowCommands; className?: string;
}) {
  const action = view.skipFor(item);
  if (!action) return null;
  const label = action === "skip" ? "跳过" : "取消跳过";
  const hint = action === "unskip" ? "取消跳过，轮到这一步时正常执行" :
    "轮到这一步时直接跳过，开始前可以取消" + (item.dependents.length ? "。依赖它的步骤也会跳过" : "");
  return <button type="button" className={className} disabled={commands.busy} title={hint}
    aria-label={label + " · " + item.title} onClick={() => void commands.send({ item, action })}>{label}</button>;
}

export function useFlowClock(live: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return now;
}

export function WorkflowProgress({ view, now }: { view: WorkflowView; now?: number }) {
  return <div className="oc-flow-progress" role="status" data-tone={view.status}>
    <StatusLabel state={view.status} />
    {view.nodes.length > 0 && <>
      <span className="oc-flow-bars" aria-hidden>{view.nodes.map(item =>
        <i key={item.nodeId} data-tone={view.recovered(item) ? "completed" : item.node.skippedByUser ? "skipped" : item.status} />)}</span>
      <span className="oc-flow-count">{view.completed} / {view.nodes.length} <small>步完成</small></span>
    </>}
    {now !== undefined && view.started !== undefined && <time className="oc-flow-clock" aria-live="off">
      <Clock3 size={14} aria-hidden />{elapsed(view.started, view.end ?? now)}
    </time>}
  </div>;
}
