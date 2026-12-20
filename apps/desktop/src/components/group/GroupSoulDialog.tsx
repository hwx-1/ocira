import React, { useState } from "react";
import { BookText, Check, Loader2, X } from "lucide-react";

export interface GroupSoulDialogProps {
  groupId: string;
  groupName: string;
  initialContent: string;
  onSave: (groupId: string, content: string) => Promise<void>;
  onClose: () => void;
}

const MAX_CHARS = 12_000;

/**
 * 群级共享宪章编辑器（GROUP_SOUL.md）：
 * 在群聊维度维护团队公共约定（编码规范、测试门禁、分支策略、禁区），
 * 自动同步注入本群所有 Bot 的讨论与工作树执行上下文。
 */
export function GroupSoulDialog({ groupId, groupName, initialContent, onSave, onClose }: GroupSoulDialogProps) {
  const [content, setContent] = useState(initialContent);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(groupId, content);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={`编辑群规范：${groupName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="flex w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-xl">
        <header className="flex items-center gap-2 border-b border-line/70 px-4 py-3">
          <BookText size={15} className="shrink-0 text-fg-muted" />
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate text-[13.5px] font-semibold text-fg">群级共享规范（GROUP_SOUL.md）</h2>
            <p className="m-0 mt-0.5 text-[11px] text-fg-faint">
              对「{groupName}」内全部 Bot 自动生效，避免在每个 Bot 的 SOUL.md 中重复维护团队规则
            </p>
          </div>
          <button
            type="button"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
            aria-label="关闭"
            onClick={onClose}
            disabled={saving}
          >
            <X size={14} />
          </button>
        </header>

        <div className="flex flex-col gap-2 p-4">
          <textarea
            aria-label="群级共享规范正文"
            className="oc-field min-h-[240px] w-full resize-y rounded-xl p-3 font-code text-[12px] leading-[1.6] text-fg"
            placeholder={`示例：\n- 所有改动必须补充单测并通过 pnpm typecheck\n- 严禁修改无关模块的样式或接口契约\n- 遇到架构分叉时调用 collab.createGate 交由群主拍板\n- 前后端联调需要确认字段时，使用 collab.askBot 直接询问同事`}
            value={content}
            maxLength={MAX_CHARS}
            onChange={(e) => setContent(e.target.value)}
          />
          <div className="flex items-center justify-between text-[11px] text-fg-faint">
            <span>禁止写入 API Key / Token 等敏感凭证（保存时自动检测）</span>
            <span className="tabular-nums">{content.length} / {MAX_CHARS}</span>
          </div>
          {error && <p className="m-0 rounded-lg bg-red-bg px-2.5 py-1.5 text-[11.5px] text-red">{error}</p>}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-line/70 px-4 py-3">
          <button
            type="button"
            className="oc-button oc-button--compact oc-button--subtle px-3 py-1.5 text-[12px]"
            onClick={onClose}
            disabled={saving}
          >
            取消
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-[12px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
            <span>保存规范</span>
          </button>
        </footer>
      </div>
    </div>
  );
}
