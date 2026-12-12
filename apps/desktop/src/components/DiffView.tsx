import React from "react";

/** 红绿着色 unified diff 视图（对齐 Codex Proposed changes 面板） */
export function DiffView({ diffText, filePath }: { diffText: string; filePath?: string }) {
  const lines = diffText.split("\n");
  return (
    <div data-code-text className="overflow-hidden rounded-lg border border-line font-code text-[11.5px] leading-[1.55]">
      {filePath && <div className="border-b border-line bg-subtle px-2.5 py-1.5 font-semibold break-all text-fg-muted">{filePath}</div>}
      <div className="max-h-[320px] overflow-auto">
        {lines.map((line, i) => {
          let cls = "text-fg-muted";
          if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
            cls = "text-fg-faint";
          } else if (line.startsWith("@@")) {
            cls = "bg-subtle text-blue";
          } else if (line.startsWith("+")) {
            cls = "bg-green-bg text-green";
          } else if (line.startsWith("-")) {
            cls = "bg-red-bg text-red";
          }
          return (
            <div key={i} className={`min-w-max px-2.5 whitespace-pre ${cls}`}>
              {line || " "}
            </div>
          );
        })}
      </div>
    </div>
  );
}
