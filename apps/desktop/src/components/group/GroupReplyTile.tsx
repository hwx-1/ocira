import type { ReactNode } from "react";
import { CopyButton } from "../thread/Markdown";

/** Keep the copy control outside the expand button. Copy the full answer,
 * never a clamped preview, progress label or internal dispatch payload. */
export function GroupReplyTile({ children, body, label, title, tone, onExpand }: {
  children: ReactNode;
  body: string;
  label: string;
  title: string;
  tone: string;
  onExpand: () => void;
}) {
  return <div className={`flex min-w-0 flex-col rounded-xl ring-1 transition-colors ${tone}`}>
    <button type="button" aria-label={label} title={title} onClick={onExpand}
      className="group/tile flex min-w-0 flex-1 flex-col gap-1 rounded-xl px-2.5 py-2 text-left">
      {children}
    </button>
    {body.trim() && <CopyButton text={body} label="复制" className="mb-1 ml-1.5 self-start px-1 py-0.5" />}
  </div>;
}
