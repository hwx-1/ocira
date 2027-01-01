import React, { memo } from "react";
import { CheckCircle2 } from "lucide-react";
import { DocumentCards, DocumentLink } from "./DocumentCards";
import type { AttachmentDisplay } from "../../lib/document-attachments";
import { ShareReply } from "../ProjectActivity";
import { ArtifactLinks, CopyButton, Markdown } from "./Markdown";

/** Shared, unboxed answer layout; process entries are rendered separately by the owning turn. */
export const AssistantReply = memo(function AssistantReply({
  body,
  bodyRef,
  artifacts,
  copyText,
  shareProject,
  state,
  label,
  ariaLabel,
  lastFailure,
  codeCursor = false,
  children,
  actions
}: {
  body: string;
  bodyRef?: React.Ref<HTMLDivElement>;
  artifacts?: AttachmentDisplay[];
  copyText?: string;
  shareProject?: string;
  state: "streaming" | "final" | "partial";
  label?: string;
  /** 不显示装饰标签时仍保留无障碍名称（Codex 式无标题答案区：视觉上只有正文） */
  ariaLabel?: string;
  lastFailure?: boolean;
  codeCursor?: boolean;
  children?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  if (!body.trim() && !children && !actions && !artifacts?.length) return null;
  const link = artifacts?.length ? (id: string, label: React.ReactNode) => {
    const file = artifacts.find(item => item.id === id && item.kind === "artifact");
    return file ? <DocumentLink file={file}>{label}</DocumentLink> : label;
  } : null;
  return (
    <article aria-label={label ?? ariaLabel} data-assistant-reply={state} data-last-failure={lastFailure || undefined}
      tabIndex={lastFailure ? -1 : undefined} className="group/answer flex min-w-0 w-full flex-col gap-2">
      {label && (
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
          {state === "final" ? <CheckCircle2 size={12} aria-hidden className="text-green" /> :
            <span aria-hidden className={`size-1.5 rounded-full ${state === "streaming" ? "bg-blue motion-safe:animate-pulse" : "bg-amber"}`} />}
          {label}
        </div>
      )}
      {body && (
        <div ref={body.trim() ? bodyRef : undefined} className="min-w-0 w-full break-words text-[14px] leading-[1.78] text-fg">
          <ArtifactLinks.Provider value={link}>
            <Markdown text={body} streaming={state === "streaming"} trailing={state === "streaming" && codeCursor
              ? <span aria-hidden className="inline-block h-[13px] w-[2px] rounded-full bg-fg-muted motion-safe:animate-pulse" />
              : undefined} />
          </ArtifactLinks.Provider>
        </div>
      )}
      {artifacts && <DocumentCards files={artifacts} />}
      {children}
      {state !== "streaming" && copyText?.trim() && (
        <div className="flex items-center gap-1">
          <CopyButton text={copyText} className="h-6 px-1.5" />
          {shareProject && state === "final" && <ShareReply projectPath={shareProject} text={copyText} />}
        </div>
      )}
      {actions}
    </article>
  );
});
