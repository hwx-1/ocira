import { ArrowDown } from "lucide-react";
import { useI18n } from "../../lib/i18n";

/**
 * 「一键回到最新消息」悬浮按钮（Codex 风格）。
 *
 * 只在用户上滑离开底部时出现：有未读条数时展开成「N 条新消息」胶囊，
 * 没有未读时是一个圆形箭头按钮。点击后平滑滚回最新消息并重新贴底。
 *
 * 按钮本身不处理滚动，位置由外层相对定位容器决定（每个对话视图把
 * 它放在滚动区容器的兄弟节点上，避免被滚动内容带走）。
 */
export function JumpToLatestButton({
  visible,
  unread,
  onClick,
  className = ""
}: {
  visible: boolean;
  unread: number;
  onClick: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (!visible) return null;
  const showCount = unread > 0;
  const label = showCount
    ? t("chat.jumpToLatestUnread", { count: unread })
    : t("chat.jumpToLatest");
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`jump-to-latest absolute bottom-3 left-1/2 z-20 inline-flex h-8 -translate-x-1/2 items-center justify-center gap-1.5 rounded-full bg-surface text-[12px] font-medium text-fg shadow-[0_6px_22px_rgba(15,23,42,0.16)] ring-1 ring-line transition-colors hover:bg-hover ${
        showCount ? "px-3" : "w-8"
      } ${className}`}
    >
      <ArrowDown size={13} className="shrink-0" />
      {showCount && <span className="whitespace-nowrap">{label}</span>}
    </button>
  );
}
