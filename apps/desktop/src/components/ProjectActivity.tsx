import { ChoiceField } from "./Controls";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bot, ListChecks, MessageSquare, Users, X } from "lucide-react";
import type { BotInfo, GroupInfo, GroupShare, GroupSendResult, ProjectActivityItem, ProjectActivityPage } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useDialogFocus } from "../lib/dialog-focus";
import { baseName, relativeTime } from "../lib/workspace-types";
import { resolveGroupProjectPaths } from "./GroupProjectsDialog";

type Directory = { groups: GroupInfo[]; bots: BotInfo[]; onClose: () => void };
type Kind = ProjectActivityItem["kind"];
const labels = { all: "全部", chat: "私聊", group: "群聊", task: "任务" };
const status: Record<string, string> = {
  running: "执行中", queued: "排队中", waiting_input: "等待回复", completed: "已完成",
  failed: "失败", cancelled: "已取消", interrupted: "已中断", awaiting_approval: "待审批"
};
const backdrop = "oc-dialog-backdrop fixed inset-0 z-[180] flex items-start justify-center px-5 pt-[12vh]";
const surface = "oc-dialog-surface flex w-full max-w-[580px] max-h-[76vh] flex-col gap-3 overflow-hidden p-5 text-[13px]";
const button = "inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";

export function ProjectActivity({ projectPath, bots, groups, onClose, onOpen }: Directory & {
  projectPath: string; onOpen: (item: ProjectActivityItem) => void;
}) {
  const dialog = useDialogFocus({ onClose });
  const [kind, setKind] = useState<Kind | "all">("all");
  const [page, setPage] = useState<ProjectActivityPage>({ items: [] });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const version = useRef(0);
  async function load(before?: ProjectActivityPage["next"]) {
    const token = ++version.current;
    setBusy(true);
    setError("");
    try {
      const data = await daemonRpc.request<ProjectActivityPage>("project.activity", {
        projectPath, kind: kind === "all" ? undefined : kind, before
      });
      if (!Array.isArray(data?.items)) throw new Error("请更新本机引擎后再打开项目会话");
      if (token === version.current) setPage(previous => {
        if (!before) return data;
        const existing = new Set(previous.items.map(row => row.kind + row.id));
        return { ...data, items: [...previous.items, ...data.items.filter(row => !existing.has(row.kind + row.id))] };
      });
    } catch (e) {
      if (token === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === version.current) setBusy(false);
    }
  }
  useEffect(() => {
    setPage({ items: [] });
    void load();
    return () => { version.current++; };
  }, [kind, projectPath]);
  return <div className={backdrop} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={dialog} className={surface} role="dialog" aria-modal="true" aria-label="项目会话">
      <header className="flex items-center justify-between gap-3">
        <h2 className="min-w-0 truncate text-[15px] font-semibold" title={projectPath}>{baseName(projectPath)} · 项目会话</h2>
        <button className={button} aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="flex items-center gap-1">
        {(Object.keys(labels) as (keyof typeof labels)[]).map(k =>
          <button key={k} aria-pressed={kind === k} className={button + " aria-pressed:bg-subtle aria-pressed:text-fg"}
            onClick={() => setKind(k)}>{labels[k]}</button>)}
      </div>
      <div className="min-h-[96px] overflow-y-auto border-t border-line pt-1">
        {page.items.map(item => {
          const bot = bots.find(b => b.id === item.botId);
          const group = groups.find(g => g.id === item.groupId);
          const Icon = item.kind === "group" ? Users : item.kind === "task" ? ListChecks : item.botId ? Bot : MessageSquare;
          const missing = item.kind === "group" ? !group : item.kind === "chat" && !!item.botId && !bot;
          return <button key={item.kind + item.id} disabled={missing} onClick={() => onOpen(item)}
            className="flex w-full items-center gap-3 rounded-lg p-2 text-left hover:bg-hover disabled:opacity-50">
            <Icon className="shrink-0 text-fg-muted" size={16} />
            <div className="min-w-0 flex-1">
              <div className="truncate">{item.title || labels[item.kind]}</div>
              <div className="truncate text-xs text-fg-muted">{[labels[item.kind], item.kind === "task" && group?.name,
                bot?.name, item.status && (status[item.status] || item.status), missing && "当前不可用"].filter(Boolean).join(" · ")}</div>
            </div>
            <span className="text-xs text-fg-muted">{relativeTime(item.updatedAt)}</span>
            <ArrowUpRight size={13} className="text-fg-faint" />
          </button>;
        })}
        {busy ? <p role="status" className="p-3 text-fg-muted">正在加载…</p> : error ?
          <div role="alert" className="text-red">{error}<button className={button} onClick={() => void load(page.next)}>重试</button></div> :
          page.next ? <button className={button} onClick={() => void load(page.next)}>加载更早记录</button> :
          !page.items.length && <p className="p-3 text-fg-muted">此项目还没有{kind === "all" ? "会话" : labels[kind]}记录</p>}
      </div>
    </div>
  </div>;
}

export const ProjectNavigation = createContext<((path: string) => void) | null>(null);
export function OpenProjectActivity({ path }: { path: string }) {
  const open = useContext(ProjectNavigation);
  return open && path ? <button className="shrink-0 rounded px-1.5 py-0.5 text-xs hover:bg-hover hover:text-fg"
    title="查看项目私聊、群聊和任务" onClick={() => open(path)}>项目会话</button> : null;
}

export type DiscussionDraft = { projectPath: string; text: string };
export const GroupShareContext = createContext<((draft: DiscussionDraft) => void) | null>(null);

export function ShareReply({ projectPath, text }: DiscussionDraft) {
  const open = useContext(GroupShareContext);
  if (!open || !projectPath || !text.trim()) return null;
  return <button className={button + " h-6 text-xs"} onClick={() => open({ projectPath, text })}>
    <Users size={13} />带到群聊
  </button>;
}

export function GroupShareDialog({ draft, groups, bots, onClose, onSent, onCreate }: Directory & {
  draft: DiscussionDraft; onSent: (groupId: string) => void; onCreate: () => void;
}) {
  const available = groups.filter(group => resolveGroupProjectPaths(group).includes(draft.projectPath));
  const [groupId, select] = useState(available[0]?.id ?? "");
  const group = available.find(g => g.id === groupId);
  const [text, change] = useState(draft.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useDialogFocus({ onClose: () => { if (!busy) onClose(); }, initialFocus: "select" });
  const request = useRef<{ id: string; body: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function send() {
    if (!group || busy || !text.trim()) return;
    const content = text.trim();
    const body = JSON.stringify([group.id, content]);
    if (request.current?.body !== body) request.current = { body, id: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const result = await daemonRpc.request<GroupSendResult>("group.share", {
        groupId, content, projectPath: draft.projectPath, memberIds: group.memberIds, requestId: request.current.id
      } satisfies GroupShare);
      if (!result?.messageId || result.groupId !== groupId || result.mode !== "chat") throw new Error("群聊未确认接收，请检查本机引擎版本");
      if (alive.current) onSent(groupId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const members = group?.memberIds.map(id => bots.find(b => b.id === id)?.name);
  return <div className={backdrop}>
    <div ref={dialog} className={surface} role="dialog" aria-modal="true" aria-label="带到群聊">
      <h2 className="truncate text-[15px] font-semibold" title={draft.projectPath}>{baseName(draft.projectPath)} · 带到群聊</h2>
      {available.length ? <>
        <ChoiceField className="oc-field rounded-lg p-2" value={groupId} aria-label="目标群聊" disabled={busy}
          options={[
            ...(!group ? [["", "请选择群聊"] as const] : []),
            ...available.map(g => [g.id, g.name] as const)
          ]}
          onChange={select} />
        <div className="max-h-20 overflow-auto break-words text-fg-muted">群成员 · {members?.map(m => m || "不可用成员").join("、") || "暂无成员"}</div>
        <textarea aria-label="将发送的文字" rows={9} className="oc-field min-h-20 resize-y rounded-lg p-3 leading-relaxed"
          disabled={busy} value={text} onChange={e => change(e.target.value)} />
        <p className="text-xs text-fg-muted">仅发送上方文字，不附带文件或历史，也不会自动派发任务。请先移除敏感内容。</p>
      </> : <p>此项目还没有群聊。建群后可从原会话再次分享。</p>}
      {error && <div role="alert" className="text-red">{error}</div>}
      <footer className="flex justify-end gap-2">
        <button className={button} disabled={busy} onClick={onClose}>取消</button>
        {available.length ? <button className="rounded-lg bg-accent px-3 py-1.5 text-accent-contrast disabled:opacity-50"
          disabled={busy || !members?.length || members.some(m => !m) || !text.trim() || text.length > 100000}
          onClick={() => void send()}>{busy ? "正在发送…" : "发送讨论"}</button> :
          <button className={button} onClick={onCreate}>新建群聊</button>}
      </footer>
    </div>
  </div>;
}
