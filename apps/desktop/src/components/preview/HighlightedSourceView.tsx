import React, { useMemo } from "react";
import { highlightCode, SYNTAX_TOKEN_CLASS } from "../../lib/code-highlight";

interface HighlightedSourceViewProps {
  source: string;
  language?: string;
}

/** 轻量只读语法高亮源码视图（用于会话文档、弹窗源码切页及非编辑态原型源码查看） */
export function HighlightedSourceView({ source, language = "" }: HighlightedSourceViewProps) {
  const lines = useMemo(() => source.replace(/\r\n?/g, "\n").split("\n"), [source]);
  const tokens = useMemo(() => highlightCode(source, language), [source, language]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-auto bg-subtle/40 font-code leading-[1.68]">
      <div className="flex min-w-max py-3">
        <div
          aria-hidden="true"
          data-code-text=""
          className="select-none border-r border-line/60 px-3 text-right text-fg-faint tabular-nums"
        >
          {lines.map((_, idx) => (
            <div key={idx}>{idx + 1}</div>
          ))}
        </div>
        <pre className="m-0 flex-1 px-4 text-fg">
          <code>
            {tokens.map((tok, idx) =>
              tok.kind === "plain" ? (
                tok.text
              ) : (
                <span key={idx} className={SYNTAX_TOKEN_CLASS[tok.kind]}>
                  {tok.text}
                </span>
              )
            )}
          </code>
        </pre>
      </div>
    </div>
  );
}
