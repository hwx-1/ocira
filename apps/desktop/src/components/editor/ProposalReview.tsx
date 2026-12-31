import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Columns2, FileWarning, Loader2, MessageSquarePlus, Rows2, ShieldAlert, X } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { languageOf, monaco, type EditorTheme } from "../../lib/monaco-setup";
import { applyUnifiedDiff, diffStat, exceedsDiffBudget, listHunks } from "../../lib/unified-diff";
import type { FileProposal, FsReadResult } from "../../lib/workspace-types";
import { usePrefs } from "../../hooks/usePrefs";
import { monacoTypography } from "../../lib/prefs";
import { DiffAnnotator } from "../DiffAnnotator";
import { DiffView } from "../DiffView";

interface ProposalReviewProps {
  proposal: FileProposal;
  theme: EditorTheme;
  /** 右侧窄 Dock：默认行内 Diff，隐藏长说明与次要文字 */
  compact?: boolean;
  /** 位于右侧 Dock 后台标签时为 false：保留审阅状态，但不劫持全局按键 */
  active?: boolean;
  disabled?: boolean;
  /** 正在提交审批决定（approve / reject） */
  busy?: "approve" | "reject";
  /** content：逐块接受后合并出的最终内容；缺省表示按引擎提案原样写入；feedback：拒绝时附带的行级批注 */
  onResolve: (approved: boolean, content?: string, feedback?: string) => void;
  onClose: () => void;
}

interface LoadedState {
  loading: boolean;
  error: string | null;
  original: string;
}

/**
 * Agent 改动内联审阅（对齐 Cursor / Codex 的 Proposed changes）：
 * 左原文、右结果；可**逐块**勾选要接受的 hunk，右栏实时反映合并结果。
 * 接受时把合并后的完整内容一并回传，由引擎在丢失更新校验后落盘。
 */
export function ProposalReview({ proposal, theme, compact = false, active = true, disabled, busy, onResolve, onClose }: ProposalReviewProps) {
  const { prefs } = usePrefs();
  const { fontFamily, fontSize, hostZoom } = monacoTypography(prefs);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const diffRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [state, setState] = useState<LoadedState>({ loading: true, error: null, original: "" });
  const [sideBySide, setSideBySide] = useState(!compact);
  const [annotate, setAnnotate] = useState(false);
  const [accepted, setAccepted] = useState<boolean[]>([]);

  // The fallback viewer and annotator each materialize one DOM row per line.
  const oversizedPatch = useMemo(() => exceedsDiffBudget(proposal.unifiedDiff, 8_000), [proposal.unifiedDiff]);
  const hunks = useMemo(() => oversizedPatch ? [] : listHunks(proposal.unifiedDiff), [proposal.unifiedDiff, oversizedPatch]);
  const stat = useMemo(() => oversizedPatch ? null : diffStat(proposal.unifiedDiff), [proposal.unifiedDiff, oversizedPatch]);
  const language = useMemo(() => languageOf(proposal.filePath), [proposal.filePath]);

  /** 按当前勾选合并出的"提议后文件"；null = 补丁套不上（文件已被改动） */
  const proposed = useMemo(() => {
    if (oversizedPatch || state.loading || state.error || !state.original) return null;
    return applyUnifiedDiff(state.original, proposal.unifiedDiff, { accept: accepted });
  }, [state.loading, state.error, state.original, proposal.unifiedDiff, accepted, oversizedPatch]);
  const oversizedResult = useMemo(() => proposed !== null && exceedsDiffBudget(proposed), [proposed]);
  const canDiff = !state.loading && !state.error && proposed !== null && !oversizedResult;

  const acceptedCount = accepted.filter(Boolean).length;
  const partial = hunks.length > 1 && accepted.length > 0 && acceptedCount !== hunks.length;
  const canAccept = !disabled && !busy && !state.loading && !state.error && !oversizedPatch && !oversizedResult &&
    (!partial || (canDiff && acceptedCount > 0));

  // 读取磁盘原文
  useEffect(() => {
    let alive = true;
    setAnnotate(false);
    if (oversizedPatch) {
      setState({ loading: false, error: "补丁超出安全预览范围，请让 Agent 拆分改动。", original: "" });
      setAccepted([]);
      return;
    }
    setState({ loading: true, error: null, original: "" });
    setAccepted([]);
    daemonRpc
      .request<FsReadResult>("fs.read", { path: proposal.filePath })
      .then((res) => {
        if (!alive) return;
        if (res.truncated || exceedsDiffBudget(res.content)) {
          setState({ loading: false, error: "文件过大或已截断，已停用部分内容合并与写入。", original: "" });
          return;
        }
        if (res.binary) {
          setState({ loading: false, error: "二进制文件不支持差异预览", original: "" });
          return;
        }
        setState({ loading: false, error: null, original: res.content });
        setAccepted(hunks.map(() => true));
      })
      .catch((err: unknown) => {
        if (!alive) return;
        const error = err instanceof Error ? err.message : String(err);
        // New files do not exist yet. Only an explicit zero-line base can
        // fall back to submitting the daemon's original, lock-checked patch.
        const creating = /\bENOENT\b/.test(error) && hunks.length === 1 &&
          /^@@ -[01],0 \+1(?:,\d+)? @@/.test(hunks[0].header) && hunks[0].removed === 0;
        setState({ loading: false, error: creating ? null : error, original: "" });
      });
    return () => {
      alive = false;
    };
  }, [proposal.approvalId, proposal.filePath, proposal.unifiedDiff, oversizedPatch, hunks]);

  // Toggle layout in place. Returning from annotation must bind models again.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !canDiff || annotate) return;
    const diff = monaco.editor.createDiffEditor(host, {
      automaticLayout: true,
      readOnly: true,
      maxComputationTime: 1500,
      useInlineViewWhenSpaceIsLimited: false,
      originalEditable: false,
      renderOverviewRuler: false,
      scrollBeyondLastLine: false,
      // 审阅场景优先"看得全"：长行折行，不让横向滚动条藏住改动
      diffWordWrap: "on",
      ignoreTrimWhitespace: false,
      padding: { top: 8, bottom: 8 }
    });
    diffRef.current = diff;
    return () => {
      diff.setModel(null);
      diff.dispose();
      diffRef.current = null;
    };
  }, [canDiff, annotate]);

  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: sideBySide, fontFamily, fontSize, lineHeight: Math.round(fontSize * 1.6) });
  }, [fontFamily, fontSize, canDiff, sideBySide, annotate]);

  // 勾选变化 → 只换 model，不重建编辑器（避免每次切换都闪一下）
  useEffect(() => {
    const diff = diffRef.current;
    if (!diff || proposed === null) return;
    const originalModel = monaco.editor.createModel(state.original, language);
    const modifiedModel = monaco.editor.createModel(proposed, language);
    const model = { original: originalModel, modified: modifiedModel };
    diff.setModel(model);
    return () => {
      // 先解除引用再 dispose，避免 Monaco 的异步语言服务仍按 URI 查找已销毁模型
      if (diffRef.current === diff && diff.getModel()?.original === originalModel) diff.setModel(null);
      originalModel.dispose();
      modifiedModel.dispose();
    };
  }, [proposed, state.original, language, proposal.filePath, canDiff, annotate]);

  useEffect(() => {
    monaco.editor.setTheme(theme);
  }, [theme]);

  // 审阅期间 ⌘⏎ 通过、Esc 关闭；批注输入框内与批注模式下不抢按键
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active) return;
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        if (canAccept && !annotate) onResolve(true, proposed ?? undefined);
      } else if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onResolve, onClose, proposed, annotate, active, canAccept]);


  const toggleHunk = (index: number) => {
    setAccepted((prev) => prev.map((v, i) => (i === index ? !v : v)));
  };

  return (
    <div className={`review-pane${compact ? " review-pane-compact" : ""}`}>
      <div className="review-head">
        <ShieldAlert size={15} color="var(--amber)" />
        <div className="review-title">
          <span className="review-path" title={proposal.filePath}>
            {proposal.relPath}
          </span>
          <span className="review-sub">{proposal.summary}</span>
        </div>
        {stat && <span className="review-stat">
          <span className="stat-add">+{stat.added}</span>
          <span className="stat-del">−{stat.removed}</span>
        </span>}
        <button
          type="button"
          className="icon-btn"
          title={annotate ? "回到对比视图" : "行级批注审阅（批注作为拒绝理由回灌给专家）"}
          disabled={oversizedPatch}
          aria-pressed={annotate}
          onClick={() => setAnnotate((v) => !v)}
        >
          <MessageSquarePlus size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={sideBySide ? "切换为行内视图" : "切换为左右对比"}
          onClick={() => setSideBySide((v) => !v)}
          disabled={!canDiff || annotate}
        >
          {sideBySide ? <Rows2 size={14} /> : <Columns2 size={14} />}
        </button>
        <button type="button" className="icon-btn" title="关闭审阅（Esc）" onClick={onClose}>
          <X size={14} />
        </button>
      </div>

      {canDiff && hunks.length > 1 && (
        <div className="review-hunks">
          <span className="review-hunks-label">逐块接受</span>
          {hunks.map((hunk) => (
            <button
              key={hunk.index}
              type="button"
              className={`hunk-chip${accepted[hunk.index] ? " on" : ""}`}
              onClick={() => toggleHunk(hunk.index)}
              title={`${hunk.header}（点击切换是否接受该块）`}
            >
              块 {hunk.index + 1}
              <span className="stat-add">+{hunk.added}</span>
              <span className="stat-del">−{hunk.removed}</span>
            </button>
          ))}
          <div className="spacer" />
          <span className="review-hunks-count">
            已选 {acceptedCount}/{hunks.length} 块
          </span>
        </div>
      )}

      <div className="review-body">
        {annotate ? (
          <div className="review-scroll">
            <DiffAnnotator
              diffText={proposal.unifiedDiff}
              onSubmit={(feedback) => onResolve(false, undefined, feedback)}
              submitLabel="拒绝并回灌批注"
              disabled={disabled}
              busy={busy === "reject"}
              hint="批注会作为拒绝理由回灌给专家，由它按 文件:行号 逐条修改后重新提交"
            />
          </div>
        ) : (
          <>
            {state.loading && (
              <div className="review-hint">
                <Loader2 size={16} className="spin" /> 正在读取 {proposal.relPath}…
              </div>
            )}
            {oversizedResult && <div className="review-hint review-error">结果超出安全预览范围，请让 Agent 拆分改动。</div>}
            {state.error && (
              <div className="review-hint review-error">
                <FileWarning size={16} /> {state.error}
              </div>
            )}
            {!state.loading && !state.error && proposed === null && (
              <>
                <div className="review-hint">
                  <FileWarning size={16} />
                  {state.original ? "文件自提议后已被改动，无法重建结果文件。" : "新建或空文件。"}以下是原始补丁，接受后仍以引擎校验为准。
                </div>
                <div className="review-scroll">
                  <DiffView diffText={proposal.unifiedDiff} filePath={proposal.relPath} />
                </div>
              </>
            )}
            <div ref={hostRef} className="review-diff" style={{ zoom: hostZoom, display: canDiff ? undefined : "none" }} />
          </>
        )}
      </div>

      <div className="review-actions">
        <span className="review-hint-inline">
          {!compact && (partial
            ? `只写入选中的 ${acceptedCount}/${hunks.length} 块，未选中的保持磁盘原样。`
            : "接受后立即写盘；拒绝则回传给专家重新规划。")}
        </span>
        <button type="button" className="btn" onClick={() => onResolve(false)} disabled={disabled || Boolean(busy)}>
          {busy === "reject" ? <Loader2 size={13} className="spin" /> : <X size={13} />}
          拒绝
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onResolve(true, proposed ?? undefined)}
          disabled={!canAccept}
        >
          {busy === "approve" ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
          {partial ? `接受选中的 ${acceptedCount} 块` : "接受并写入"}
          <kbd className="kbd">⌘⏎</kbd>
        </button>
      </div>
    </div>
  );
}
