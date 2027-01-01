import { Popover } from "radix-ui";
import { Reply, Search, X } from "lucide-react";
import { useRef, useState } from "react";
import { messagePreview } from "../../lib/group-presentation";
import { relativeTime, type GroupMessageView, type BotInfo } from "../../lib/workspace-types";

export function GroupHistorySearch({ messages, bots, onReply }: {
  messages: GroupMessageView[];
  bots: Map<string, BotInfo>;
  onReply: (reply: {id: number; author: string; snippet: string}) => void;
}) {
  const replying = useRef(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <button type="button" className="gc-tool-btn" aria-label="搜索群消息" title="搜索群消息">
        <Search size={15} aria-hidden />
        <span>搜索</span>
      </button>
    </Popover.Trigger>
    {open && <Popover.Portal>
      <Popover.Content align="end" sideOffset={12} collisionPadding={12} aria-label="搜索群消息"
        className="oc-popover gc-search-popover" onCloseAutoFocus={event => {
          if (replying.current) event.preventDefault();
          replying.current = false;
        }}>
        <label className="gc-find">
          <Search size={16} />
          <input placeholder="搜索本群已加载的消息" aria-label="搜索本群已加载的消息" value={query}
            onChange={event => setQuery(event.target.value)} />
          <Popover.Close aria-label="关闭搜索"><X size={15} /></Popover.Close>
        </label>
        <div className="mt-2 max-h-[45vh] overflow-y-auto">
          {messages.slice().reverse().map(m => {
            const author = m.sender === "user" ? "我" : m.botId ? bots.get(m.botId)?.name ?? "成员" : "系统";
            const snippet = messagePreview(m);
            const index = (snippet + " " + author).toLowerCase().indexOf(query.trim().toLowerCase());
            if (!snippet || index < 0) return null;
            const start = index > snippet.length ? 0 : Math.max(0, index - 28);
            return <button className="gc-hit" type="button" key={m.id} title="引用此消息" onClick={() => {
              replying.current = true;
              setOpen(false);
              onReply({ id: m.id, author, snippet: snippet.slice(start, start + 120) });
            }}>
              <span className="flex items-center gap-2 text-xs text-fg-muted">{author} · {relativeTime(m.createdAt)}
                <Reply size={13} className="ml-auto" /></span>
              <span className="mt-1 line-clamp-2">{start > 0 && "…"}{snippet.slice(start, start + 160)}</span>
            </button>;
          })}
          <p className="gc-no-result text-center text-xs text-fg-muted">暂无匹配的消息</p>
        </div>
      </Popover.Content>
    </Popover.Portal>}
  </Popover.Root>;
}
