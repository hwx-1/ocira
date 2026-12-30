import React, { useEffect, useRef, useState } from "react";
import { GitBranch, Loader2, Sparkles } from "lucide-react";
import type { GitCommitTargetPlan, GitPlanFile } from "@myagent/protocol-sdk";
import { ChoiceCheck } from "../Controls";

const groups: { id: GitPlanFile["group"]; label: string }[] = [
  { id: "conflict", label: "冲突文件" }, { id: "staged", label: "已暂存" },
  { id: "modified", label: "已修改" }, { id: "untracked", label: "未跟踪文件 · 默认不纳入提交" }
];

type Props = {
  target: GitCommitTargetPlan;
  batch: boolean;
  checked: boolean;
  files: Set<string>;
  disabled: boolean;
  message: string;
  toggle: (checked: boolean) => void;
  toggleFile: (path: string, checked: boolean) => void;
  edit: (text: string) => void;
  draft?: (cwd: string, paths: string[]) => Promise<string | null>;
};

export function CommitPlanTarget({ target, batch, checked, files, disabled, message, toggle, toggleFile, edit, draft }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const inputId = React.useId();
  const locked = disabled || !!target.blockReason;
  useEffect(() => {
    setBusy(false);
    setError("");
    return () => { generation.current++; };
  }, [target, files, checked, message, locked]);

  async function generate() {
    if (!draft || !checked || locked || !files.size || busy) return;
    const request = ++generation.current;
    setBusy(true);
    setError("");
    try {
      const result = await draft(target.worktreePath, [...files]);
      if (request !== generation.current) return;
      if (!result?.trim() || result.length > 8000) throw Error();
      edit(result.trim());
    } catch {
      if (request === generation.current) setError("生成失败，请重试或手动填写。");
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }

  return <div className="go-commit-target">
    <div className="go-commit-card">
      <header title={target.worktreePath}>
        {batch && <ChoiceCheck checked={checked} disabled={locked} onChange={toggle} aria-label={"选择提交目标 " + target.branch} />}
        <GitBranch size={16} aria-hidden />
        <code>{target.branch}</code>
        <span>{checked ? files.size : 0} / {target.files.length} 个文件</span>
      </header>
      {target.blockReason && <p role="alert">{target.blockReason.message}</p>}
      {checked && groups.map(group => {
        const rows = target.files.filter(file => file.group === group.id);
        if (!rows.length) return null;
        return <div key={group.id} role="group" aria-label={group.label}>
          {(group.id === "conflict" || group.id === "untracked") && <p>{group.label}</p>}
          {rows.map(file => <label key={file.path} title={file.path}>
            <ChoiceCheck checked={files.has(file.path)} disabled={locked || !file.selected || file.group === "conflict"}
              onChange={next => toggleFile(file.path, next)} aria-label={"选择文件 " + file.path} />
            <code>{file.path}</code>
            {file.additions !== undefined || file.deletions !== undefined ?
              <span><span className="text-green">+{file.additions ?? 0}</span> <span className="text-red">−{file.deletions ?? 0}</span></span>
              : <span>{file.group === "untracked" ? "新增" : group.label}</span>}
          </label>)}
        </div>;
      })}
    </div>
    {checked && !target.blockReason && <>
      <div className="go-commit-label">
        <label htmlFor={inputId}>提交说明</label>
        {draft && <button type="button" className="oc-button oc-button--compact gap-1.5" title="将已选文件的差异交给模型生成说明，未跟踪文件仅提供文件名"
          disabled={locked || busy || !files.size} onClick={() => void generate()}>
          {busy ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <Sparkles size={14} />} {busy ? "生成中" : "生成"}
        </button>}
      </div>
      <textarea id={inputId} rows={message.includes("\n") ? 3 : 1} disabled={locked} maxLength={8000}
        placeholder="填写提交说明" value={message} onChange={e => edit(e.target.value)} />
      {error && <span role="alert" className="text-red">{error}</span>}
    </>}
  </div>;
}
