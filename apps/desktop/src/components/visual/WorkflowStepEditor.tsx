import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, CircleAlert, CircleCheck, Copy, GitMerge, Info, LoaderCircle, RefreshCcw, Sparkles, Undo2 } from "lucide-react";
import type { VisualNodeItem } from "./agent-visual-model";
import type { WorkflowCommands } from "./workflow-commands";
import type { WorkflowView } from "./workflow-view";

export type StepDraft = {
  original: string;
  text: string;
  revision: number;
  attemptId?: string;
  status: VisualNodeItem["status"];
  adopted?: { before: string; guidance: string };
};

export function createDraft(item: VisualNodeItem, view: WorkflowView): StepDraft {
  const original = item.node.instruction ?? "";
  return { original, text: original, status: item.status, attemptId: view.active?.attemptId,
    revision: item.node.revision?.revision ?? 0 };
}

export function FailureNote({ item }: { item: VisualNodeItem }) {
  if (item.node.skippedByUser) return <section className="oc-flow-note">
    <strong><Info size={16} />已按你的设置跳过</strong>
    <p>这一步没有执行。</p>
  </section>;
  const reason = item.node.failureSummary || "未收到具体原因，请查看本步骤的操作记录。";
  return <section className="oc-flow-note" data-tone="failed">
    <strong><CircleAlert size={16} />{item.node.skipped ? "前置步骤没有完成" :
      item.node.autoSkipped ? "执行失败，已自动跳过" : item.title + "未完成"}</strong>
    <p>{reason}</p>
  </section>;
}

/** Suggestions describe checks to perform. Never infer an endpoint, file or
 * fix from an error message or copy its untrusted contents into an instruction. */
export function recoveryHint(item: VisualNodeItem) {
  const reason = item.node.failureSummary ?? "";
  if (/401|403|授权|权限|拒绝/.test(reason)) return "先核对当前账号、授权和操作范围。权限不足时说明所需授权并等待确认，不切换账号或绕过权限。";
  if (/404|未找到|不存在|ENOENT/i.test(reason)) return "先核对项目中已有的路径、调用方式与实际配置，确认目标存在后再继续。不要猜测地址。";
  if (/连接|网络|超时|429|timeout|ECONN|rate.limit/i.test(reason)) return "先确认连接与服务状态，再核对上次请求是否已经生效。不要重复发送结果不明的请求。";
  if (item.isVerificationStep) return "核对上游变更和实际检查结果，定位首个未通过的检查。重新验证并说明依据，不能执行时列出阻塞原因。";
  return "先核对已有成果和上次失败的原因。保留已完成的工作，只处理本步骤的剩余部分，并说明完成依据。";
}

export function WorkflowStepEditor({ view, item, draft, onChange, commands, onBack, onSent }: {
  view: WorkflowView;
  item: VisualNodeItem;
  draft: StepDraft;
  onChange: (draft: StepDraft) => void;
  commands: WorkflowCommands;
  onBack: () => void;
  onSent: () => void;
}) {
  const inputId = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = editor.current;
    if (!field) return;
    field.style.height = "";
    field.style.height = Math.max(field.clientHeight, field.scrollHeight) + "px";
  }, [draft.text]);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [advice, setAdvice] = useState<{ key: string; guidance?: string; failed?: boolean }>();
  const action = view.actionFor(item);
  const changed = draft.text.trim() !== draft.original.trim();
  const conflict = draft.revision !== (item.node.revision?.revision ?? 0) || draft.attemptId !== view.active?.attemptId;
  const valid = Boolean(action && !conflict && changed && draft.text.trim() && draft.text.length <= 4000);
  const retry = action === "retry";
  const adviceKey = [view.active?.attemptId, item.nodeId, item.node.attempt, item.node.revision?.revision].join("/");
  const response = advice?.key === adviceKey ? advice : undefined;
  const requesting = Boolean(response && !response.failed && !response.guidance);
  const askAgent = async () => {
    if (requesting || !retry || conflict) return;
    setAdvice({ key: adviceKey });
    try {
      const guidance = await commands.suggest(item);
      setAdvice({ key: adviceKey, guidance });
    } catch {
      setAdvice({ key: adviceKey, failed: true });
    }
  };
  const hint = draft.adopted?.guidance || response?.guidance || recoveryHint(item);
  const suggested = draft.text.trimEnd().endsWith(hint);
  const canAppend = !suggested && (draft.text.trimEnd().length + 2 + hint.length <= 4000);
  const submit = async () => {
    if (!valid || commands.busy) return;
    if (await commands.send({ item, instruction: draft.text.trim() })) onSent();
  };
  const update = (text: string, adopted?: StepDraft["adopted"]) => {
    setCopied(false);
    setCopyFailed(false);
    commands.clearError();
    onChange({ ...draft, text, adopted });
  };
  return <>
    <div className="oc-flow-drawer-body">
      {item.status === "failed" && <FailureNote item={item} />}
      {(!action || conflict) && <section className="oc-flow-note" role="status" data-tone="warning">
        <strong><Info size={16} />步骤状态已更新，草稿已保留</strong>
        <p>{action && conflict ? "指令已被修改。核对最新指令后再编辑，避免覆盖其他修改。" :
          "当前无法提交此草稿。你可以复制内容，回到对话继续处理。"}</p>
        {action && conflict && <button type="button" className="oc-flow-link" onClick={() => onChange(createDraft(item, view))}>载入最新指令</button>}
      </section>}
      {retry && draft.status === "running" && <p className="oc-flow-muted">你编辑时，这一步执行失败。草稿仍在，请核对后重试。</p>}
      <div className="oc-flow-field">
        <label htmlFor={inputId}>步骤指令<span>{changed ? "待保存 · " : ""}v{draft.revision + (changed ? 2 : 1)}</span></label>
        <div className="oc-flow-input">
          <textarea ref={editor} id={inputId} value={draft.text} maxLength={4000} autoFocus disabled={commands.busy}
            placeholder="说明本步骤要做什么、范围和完成条件" onChange={event => update(event.target.value)}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }} />
          <span data-over={draft.text.length > 4000}>{draft.text.length} / 4000</span>
        </div>
        {!draft.text.trim() && <small role="alert">步骤指令不能为空</small>}
        {draft.text.length > 4000 && <small role="alert">请将指令精简到 4000 字以内</small>}
      </div>
      {retry ? <section className="oc-flow-note" data-suggested={suggested}>
        <strong>{suggested ? <><CircleCheck size={16} />已采用建议</> :
          <><Sparkles size={16} />{response?.guidance ? "Agent 建议" : "处理建议"}</>}</strong>
        <p aria-live="polite">{hint}</p>
        {response?.failed && <p role="alert">未能生成 Agent 建议。可以继续手动修改，或采用上方的通用建议。</p>}
        <div className="oc-flow-suggest-actions">
          {!suggested && <button type="button" className="oc-flow-link" disabled={!canAppend || requesting || commands.busy || conflict}
            title={!canAppend ? "追加后会超过 4000 字" : "追加到当前草稿"}
            onClick={() => update([draft.text.trimEnd(), hint].filter(Boolean).join("\n\n"),
              { before: draft.text, guidance: hint })}>采用建议</button>}
          {!suggested && !conflict && <button type="button" className="oc-flow-link"
            title="由当前模型根据步骤指令和错误摘要生成，采用前不会改变草稿" disabled={requesting || commands.busy}
            onClick={() => void askAgent()}>{requesting ? <><LoaderCircle size={14} className="motion-safe:animate-spin" />正在生成…</> :
              response?.guidance ? "重新生成" : "让 Agent 分析"}</button>}
          {draft.adopted && draft.adopted.before !== draft.original && <button type="button"
            className="oc-flow-link" disabled={commands.busy} onClick={() => update(draft.adopted!.before)}>
            <Undo2 size={14} />撤销采用</button>}
          {changed && <button type="button" className="oc-flow-link" disabled={commands.busy}
            onClick={() => update(draft.original)}><Undo2 size={14} />还原原指令</button>}
        </div>
      </section> : action && <section className="oc-flow-note" data-tone="running">
        <strong><Info size={16} />{action === "running" ? "从下一次操作开始生效" : "开始这一步时生效"}</strong>
        <p>{action === "running" ? "只调整本步骤的后续操作。已发出的请求不会撤回，其他分支继续执行。" :
          "新指令会替换这一步的执行要求。已有依赖、执行角色与权限保持不变。"}</p>
        {changed && <button type="button" className="oc-flow-link" onClick={() => update(draft.original)}><Undo2 size={14} />还原原指令</button>}
      </section>}
      {retry && <div className="oc-flow-fine"><GitMerge size={15} />只重试这一步，成功后自动继续后续步骤。</div>}
      {copyFailed && <p role="alert">无法访问剪贴板，请选中文本复制。</p>}
    </div>
    <div className="oc-flow-drawer-footer">
      <button type="button" className="oc-flow-btn" onClick={onBack}>取消</button>
      {!action || conflict ? <button type="button" className="oc-flow-btn is-primary" onClick={async () => {
        try { await navigator.clipboard.writeText(draft.text); setCopied(true); } catch { setCopyFailed(true); }
      }}><Copy size={15} />{copied ? "已复制" : "复制草稿"}</button> :
        <button type="button" className="oc-flow-btn is-primary" disabled={!valid || commands.busy}
          onClick={() => void submit()}>{retry ? <RefreshCcw size={16} /> : action === "running" ? <ArrowUp size={16} /> : <Check size={16} />}
          {commands.busy ? "正在提交…" : retry ? "保存并重试" : action === "running" ? "发送修改" : "保存修改"}
        </button>}
    </div>
  </>;
}
