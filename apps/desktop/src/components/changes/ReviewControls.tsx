import React, { useEffect, useRef, useState } from "react";
import { DropdownMenu as Menu, Popover } from "radix-ui";
import { ArrowRight, Check, ChevronDown, ChevronRight, Columns2, CornerDownLeft, FolderGit2,
  GitBranch, GitCommitHorizontal, GitCompare, History, Loader2, Rows2, Search, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { GitReviewTargets } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { defaultComparison, REVIEW_LABEL } from "../../lib/review-data";
import type { RepoChangesController } from "../../lib/useRepoChanges";

export interface DiffViewPrefs { sideBySide: boolean; ignoreWhitespace: boolean; wordWrap: boolean }
export function MenuItem({ icon: Icon, children, onSelect, checked, disabled, danger }: {
  icon?: LucideIcon; children: React.ReactNode; onSelect: () => void; checked?: boolean; disabled?: boolean; danger?: boolean;
}) {
  return <Menu.Item className="rv-action" data-danger={danger || undefined} disabled={disabled} onSelect={onSelect}>
    {Icon && <Icon size={15} />}<span>{children}</span>{checked && <Check size={15} aria-label="已选择" />}
  </Menu.Item>;
}

export function MenuPanel({ label, children, align = "end" }: {
  label: string; children: React.ReactNode; align?: "start" | "end";
}) {
  return <Menu.Portal><Menu.Content aria-label={label} className="oc-popover rv-menu" sideOffset={6} align={align}
    collisionPadding={10}>{children}</Menu.Content></Menu.Portal>;
}

function SubMenu({ icon: Icon, name, children, onOpenChange }: {
  icon?: LucideIcon; name: string; children: React.ReactNode; onOpenChange?: (open: boolean) => void;
}) {
  return <Menu.Sub onOpenChange={onOpenChange}>
    <Menu.SubTrigger className="rv-action">{Icon && <Icon size={15} />}<span>{name}</span><ChevronRight size={14} /></Menu.SubTrigger>
    <Menu.Portal><Menu.SubContent className="oc-popover rv-menu" sideOffset={4} collisionPadding={8}>
      {children}
    </Menu.SubContent></Menu.Portal>
  </Menu.Sub>;
}

export function DisplayOptions({ prefs, update }: { prefs: DiffViewPrefs; update: (options: Partial<DiffViewPrefs>) => void }) {
  return <SubMenu name="显示选项" icon={SlidersHorizontal}>
    <MenuItem icon={Rows2} checked={!prefs.sideBySide} onSelect={() => update({ sideBySide: false })}>行内比较</MenuItem>
    <MenuItem icon={Columns2} checked={prefs.sideBySide} onSelect={() => update({ sideBySide: true })}>并排比较</MenuItem>
    <Menu.Separator />
    <MenuItem icon={CornerDownLeft} checked={prefs.wordWrap} onSelect={() => update({ wordWrap: !prefs.wordWrap })}>自动换行</MenuItem>
    <MenuItem icon={GitCompare} checked={prefs.ignoreWhitespace} onSelect={() => update({ ignoreWhitespace: !prefs.ignoreWhitespace })}>忽略空白字符</MenuItem>
  </SubMenu>;
}

const EMPTY: GitReviewTargets = { branch: "", upstream: null, commits: [], branches: [] };
export function ReviewScope({ controller: c, taskId, onManage, onError }: {
  controller: RepoChangesController; taskId?: string; onManage?: (action?: "history") => void;
  onError: (error: string) => void;
}) {
  const [targets, setTargets] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [query, setQuery] = useState("");
  const [comparing, setComparing] = useState(false);
  const request = useRef(0);
  useEffect(() => {
    setBusy(false);
    setProblem("");
    setComparing(false);
    setTargets(EMPTY);
    setQuery("");
    return () => { request.current++; };
  }, [c.sourceKey, c.active]);
  const cancelPending = () => {
    request.current++;
    setBusy(false);
    setComparing(false);
  };
  const load = async (choose = false) => {
    const id = ++request.current;
    setBusy(true);
    setProblem("");
    try {
      const data = await daemonRpc.request<GitReviewTargets>("git.reviewTargets", { cwd: c.cwd });
      if (id !== request.current) return;
      setTargets(data);
      if (choose) {
        const target = defaultComparison(data);
        if (!target) { onError("暂时没有可比较的其他分支。"); return; }
        c.setRange({ scope: "branch", baseRef: target.ref, headRef: "HEAD" });
      }
    } catch (err) {
      if (id !== request.current) return;
      const message = err instanceof Error ? err.message : String(err);
      if (choose) onError(message);
      else setProblem(message);
    } finally { if (id === request.current) setBusy(false); }
  };
  const current = c.changes?.branch || targets.branch || "HEAD";
  const compared = targets.branches.find(item => item.ref === c.range.baseRef)?.name ??
    c.range.baseRef?.replace(/^refs\/(heads|remotes)\//, "");
  const selected = targets.commits.find(item => item.sha === c.range.headRef);
  const branches = targets.branches.filter(item => item.ref !== "refs/heads/" + current &&
    item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const item = (scope: "turn" | "working" | "staged" | "unstaged" | "base") =>
    <MenuItem checked={c.scope === scope} onSelect={() => { cancelPending(); c.setScope(scope); }}>{REVIEW_LABEL[scope]}</MenuItem>;

  return <>
    <Menu.Root modal={false}>
      <Menu.Trigger type="button" className="rv-scope" aria-label={"比较范围，" + REVIEW_LABEL[c.scope]}>
        {REVIEW_LABEL[c.scope]}{busy ? <Loader2 size={13} className="animate-spin" /> : <ChevronDown size={13} />}
      </Menu.Trigger>
      <MenuPanel align="start" label="选择比较范围">
        {taskId && <>{item("turn")}<Menu.Separator /></>}
        {item("working")}{item("unstaged")}{item("staged")}<Menu.Separator />
        <SubMenu name="已提交" onOpenChange={open => { if (open) void load(); }}>
          {busy ? <div className="rv-explain">正在读取提交…</div> : problem ? <div className="rv-explain">{problem}</div> :
            !targets.commits.length ? <div className="rv-explain">还没有提交记录</div> :
            targets.commits.map(commit => <Menu.Item key={commit.sha} className="rv-action rv-commit"
              title={commit.subject} onSelect={() => { cancelPending(); c.setRange({ scope: "commit", headRef: commit.sha }); }}>
              <GitCommitHorizontal size={15} /><span>{commit.subject || "无提交说明"}</span>
              <code>{commit.sha.slice(0, 7)}</code>{selected === commit && <Check size={14} />}
            </Menu.Item>)}
          {onManage && <><Menu.Separator /><MenuItem icon={History} onSelect={() => onManage("history")}>查看提交记录</MenuItem></>}
        </SubMenu>
        <MenuItem checked={c.scope === "branch"} onSelect={() => {
          if (c.scope === "branch") { setQuery(""); setComparing(true); void load(); }
          else void load(true);
        }}>分支</MenuItem>
        {c.initialRange.scope === "base" && <><Menu.Separator />{item("base")}</>}
      </MenuPanel>
    </Menu.Root>
    {c.scope === "branch" && <Popover.Root open={comparing} onOpenChange={open => {
      setComparing(open);
      if (open) { setQuery(""); void load(); }
    }}>
      <Popover.Trigger className="rv-compare" aria-label="选择比较对象" title={current + " → " + compared}>
        <span>{current}</span><ArrowRight size={13} /><span>{compared}</span><ChevronDown size={13} />
      </Popover.Trigger>
      <Popover.Portal><Popover.Content sideOffset={6} collisionPadding={10} align="start" aria-label="比较对象" className="rv-refs rv-menu oc-popover">
        {targets.branches.length > 7 && <label className="rv-input"><Search size={14} />
          <input value={query} placeholder="搜索分支" onChange={event => setQuery(event.target.value)} /></label>}
        {busy ? <div className="rv-explain">正在读取分支…</div> : problem ? <div className="rv-explain">{problem}</div> :
          !branches.length ? <div className="rv-explain">没有匹配的分支</div> :
          branches.map(item => <button type="button" className="rv-action" key={item.ref} title={item.ref} onClick={() => {
            setComparing(false);
            c.setRange({ scope: "branch", headRef: "HEAD", baseRef: item.ref });
          }}><GitBranch size={15} /><span>{item.name}</span>{item.ref === c.range.baseRef && <Check size={14} />}</button>)}
        {targets.truncated && <div className="rv-explain">仅显示最近 1,000 个分支</div>}
        {onManage && <><hr /><button type="button" className="rv-action" onClick={() => { setComparing(false); onManage(); }}>
          <FolderGit2 size={15} /><span>切换工作树与分支</span></button></>}
      </Popover.Content></Popover.Portal>
    </Popover.Root>}
    {c.scope === "commit" && <span className="rv-revision" title={selected?.subject}>{c.range.headRef?.slice(0, 7)}</span>}
  </>;
}
