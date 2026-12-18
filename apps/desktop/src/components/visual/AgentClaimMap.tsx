import React, { useId, useState } from "react";
import {
  Bot, CheckCircle2, ChevronRight, Circle, CircleAlert, CircleX, Clock3, GitFork, Hand,
  ListTree, Network, PauseCircle, PlayCircle, ShieldAlert
} from "lucide-react";
import { buildClaimForest, type ClaimBranch, type ClaimHub, type ClaimOptions } from "./claim-forest";
import "./agent-claim-map.css";

const STATUS = {
  open: ["待认领", Clock3],
  claimed: ["已认领 · 等待执行", Hand],
  running: ["执行中", PlayCircle],
  completed: ["已完成", CheckCircle2],
  failed: ["失败", CircleX],
  cancelled: ["已取消", PauseCircle],
  waiting_approval: ["待审批", ShieldAlert],
  pending: ["未开始", Clock3],
  unconfirmed: ["未确认", CircleAlert],
  idle: ["待命", Circle],
  destroyed: ["已释放", Circle]
} as const;

function Connector({ live, first }: { live: boolean; first: boolean }) {
  const path = first ? "M0 10H36" : "M0 0Q0 10 11 10H36";
  return (
    <svg className="oc-claim-edge" viewBox="0 0 36 20" preserveAspectRatio="none" aria-hidden="true">
      <path d={path} pathLength="36" />
      {live && <path d={path} pathLength="36" data-claim-flow="" />}
    </svg>
  );
}

const EVENTS = {
  agent_created: "创建", agent_destroyed: "释放", task_published: "派发", task_claimed: "认领",
  task_started: "开始执行", task_progress: "汇报", task_finished: "结束"
} as const;
const actionTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function ExpandedHandoff({ branch }: { branch: ClaimBranch }) {
  const t = branch.task;
  if (!t) return null;
  return (
    <div className="oc-claim-transcript">
      <strong>{branch.title}</strong> · {branch.agent}
      {branch.dependencies && branch.dependencies.length > 0 && <div>前置：{branch.dependencies.join("、")}</div>}
      {branch.history?.length ? (
        <ol aria-label="进度记录">
          {branch.history.map(event => (
            <li key={event.id}>
              {Number.isFinite(event.timestamp) && event.timestamp > 0 && event.timestamp < 8.64e15 &&
                <time className="mr-1.5 tabular-nums">{actionTime.format(event.timestamp)}</time>}
              <span>{event.status ? STATUS[event.status][0] : EVENTS[event.kind]}</span>
              {event.summary && ` · ${event.summary}`}
            </li>
          ))}
        </ol>
      ) : t.progress.length > 0 && (
        <ol aria-label="进度记录">
          {t.progress.map((p, i) => (
            <li key={i}><span>{p.phase}</span> {p.summary}</li>
          ))}
        </ol>
      )}
      {t.status === "completed" && t.outputSummary && <div>交付：{t.outputSummary}</div>}
      {t.error && ["failed", "cancelled"].includes(t.status) && <div className="text-red">{t.error}</div>}
      {branch.state === "unconfirmed" && <div>未收到子任务终态</div>}
    </div>
  );
}

interface ClaimMapProps extends ClaimOptions {
  forest?: ReturnType<typeof buildClaimForest>;
  onSelectNode?: (id: string) => void;
  selectedNodeId?: string | null;
}

function Branch({ branch, first, onSelectNode, selectedNodeId }: Pick<ClaimMapProps, "onSelectNode" | "selectedNodeId"> & { branch: ClaimBranch; first: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const live = branch.state === "running";
  const [stateLabel, Icon] = STATUS[branch.state];
  const clickable = Boolean(branch.task || (branch.nodeId && onSelectNode));
  const headline = branch.step ? branch.title : branch.agent;
  const caption = branch.step ? `计划步骤 ${branch.step} · ${branch.agent}` : branch.title;
  const body = <>
    <span className="oc-claim-who">
      {branch.step ? <ListTree size={13} aria-label="计划步骤" /> : branch.role === "lead" ? <GitFork size={13} aria-label="子主控" /> : <Bot size={13} aria-hidden />}
      <b title={headline}>{headline}</b>
      <span className="oc-claim-state"><Icon size={12} aria-hidden />{stateLabel}</span>
      {branch.percent !== undefined && <span className="oc-claim-percent">{branch.percent}%</span>}
      {clickable && <ChevronRight className="oc-claim-chevron" size={12} aria-hidden />}
    </span>
    <span className="oc-claim-title" title={caption}>{caption}</span>
    {branch.note && stateLabel !== branch.note && (
      <span className="oc-claim-output" title={branch.note}>
        <span key={live ? branch.note : undefined}>{branch.note}</span>
      </span>
    )}
  </>;
  return (
    <li data-claim-state={branch.state} data-board-status={branch.task && branch.state}>
      <Connector live={live} first={first} />
      {clickable ? (
        <button className="oc-claim-leaf" type="button"
          data-execution-node={branch.nodeId}
          aria-pressed={branch.nodeId ? selectedNodeId === branch.nodeId : undefined}
          aria-expanded={branch.task ? expanded : undefined}
          aria-controls={branch.task && expanded ? panel : undefined}
          onClick={() => branch.nodeId ? onSelectNode?.(branch.nodeId) : setExpanded(open => !open)}>
          {body}
        </button>
      ) : <div className="oc-claim-leaf">{body}</div>}
      {expanded && branch.task && <div id={panel}><ExpandedHandoff branch={branch} /></div>}
    </li>
  );
}

function Hub({ hub, onSelectNode, selectedNodeId }: Pick<ClaimMapProps, "onSelectNode" | "selectedNodeId"> & { hub: ClaimHub }) {
  const [folded, setFolded] = useState(false);
  const list = useId();
  const live = hub.branches.filter(b => b.state === "running").length;
  return (
    <div className="oc-claim-hub" data-folded={folded}>
      <button type="button" className="oc-claim-publisher" aria-expanded={!folded}
        aria-label={`${folded ? "展开" : "收起"} ${hub.publisher} 的 ${hub.branches.length} 条分支`}
        aria-controls={list} onClick={() => setFolded(!folded)}>
        {hub.parent && <span className="oc-claim-parent" title={hub.parent}>{hub.parent} ›</span>}
        <span><Network size={13} aria-hidden /><b title={hub.publisher}>{hub.publisher}</b></span>
        <span>{live > 1 ? `${live} 路并行` : `${hub.branches.length} 项`}<ChevronRight size={11} aria-hidden /></span>
      </button>
      <ol id={list} hidden={folded} aria-label={hub.publisher + " 的认领分支"}>
        {hub.branches.map((branch, i) => <Branch key={branch.key} branch={branch} first={i === 0}
          onSelectNode={onSelectNode} selectedNodeId={selectedNodeId} />)}
      </ol>
    </div>
  );
}

export function AgentClaimMap({ forest, onSelectNode, selectedNodeId, ...options }: ClaimMapProps) {
  const { groups, rounds } = forest ?? buildClaimForest(options);
  if (groups.length === 0) return (
    <div role="status" className="p-4 text-center text-xs text-fg-muted">
      {rounds.length ? "当前筛选条件下没有匹配的分支" : "尚无派发或认领记录"}
    </div>
  );
  return (
    <section aria-label="任务派发与认领关系" className="oc-claim-map">
      {groups.map((hub, i) => <React.Fragment key={hub.key}>
        {rounds.length > 1 && hub.round !== groups[i - 1]?.round && (
          <div className="oc-claim-round">第 {hub.round} 轮</div>
        )}
        <Hub hub={hub} onSelectNode={onSelectNode} selectedNodeId={selectedNodeId} />
      </React.Fragment>)}
    </section>
  );
}
