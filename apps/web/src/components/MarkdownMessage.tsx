"use client";

import React, { useState } from "react";
import { stripTurnFollowUpBlock } from "@myagent/protocol-sdk";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, Terminal } from "lucide-react";

interface MarkdownMessageProps {
  content: string;
}

function CodeBlock({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const match = /language-(\w+)/.exec(className || "");
  const isBlock = Boolean(match) || String(children).includes("\n");

  if (!isBlock) {
    return (
      <code
        className="px-1.5 py-0.5 mx-0.5 rounded bg-muted border border-border font-mono text-[12px] text-foreground"
        {...props}
      >
        {children}
      </code>
    );
  }

  const language = match?.[1] || "text";

  const extractRawText = (node: React.ReactNode): string => {
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(extractRawText).join("");
    if (React.isValidElement(node) && node.props) {
      return extractRawText((node.props as { children?: React.ReactNode }).children);
    }
    return "";
  };

  const handleCopy = async () => {
    const raw = extractRawText(children).replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(raw);
    } catch {
      // 非安全上下文（http 局域网访问）下 clipboard API 不可用时的降级方案
      const ta = document.createElement("textarea");
      ta.value = raw;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="my-3 rounded-xl border border-border bg-surface overflow-hidden">
      <div className="flex items-center justify-between px-3.5 py-2 border-b border-border bg-muted/60 text-caption text-muted-foreground">
        <span className="flex items-center gap-1.5 font-mono text-caption text-foreground-secondary">
          <Terminal className="h-3.5 w-3.5" />
          {language}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors text-caption"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[color:var(--success-fg)]" />
              <span className="text-[color:var(--success-fg)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制代码</span>
            </>
          )}
        </button>
      </div>
      <div className="p-3.5 overflow-x-auto text-[13px] font-mono leading-relaxed">
        <code className={className} {...props}>
          {children}
        </code>
      </div>
    </div>
  );
}

export function MarkdownMessage({ content }: MarkdownMessageProps) {
  const visible = stripTurnFollowUpBlock(content, true);
  return (
    <div className="text-sm leading-relaxed text-foreground space-y-3 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          code: CodeBlock,
          pre: ({ children }) => <>{children}</>,
          h1: ({ children }) => <h1 className="text-xl font-bold text-foreground pt-2 pb-1 border-b border-border">{children}</h1>,
          h2: ({ children }) => <h2 className="text-lg font-semibold text-foreground pt-2">{children}</h2>,
          h3: ({ children }) => <h3 className="text-base font-semibold text-foreground pt-1">{children}</h3>,
          p: ({ children }) => <p className="leading-7 text-foreground-secondary">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 space-y-1.5 text-foreground-secondary">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1.5 text-foreground-secondary">{children}</ol>,
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-[var(--gray-6)] bg-surface pl-3.5 py-1.5 rounded-r-lg text-foreground-secondary italic">
              {children}
            </blockquote>
          ),
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-left border-collapse text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-surface text-foreground border-b border-border">{children}</thead>,
          th: ({ children }) => <th className="px-3 py-2 font-semibold">{children}</th>,
          td: ({ children }) => <td className="px-3 py-2 border-t border-border text-foreground-secondary">{children}</td>,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4 hover:opacity-75">
              {children}
            </a>
          )
        }}
      >
        {visible}
      </ReactMarkdown>
    </div>
  );
}