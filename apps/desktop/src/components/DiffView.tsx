import React from "react";

/** 红绿着色 unified diff 视图（对齐 Codex Proposed changes 面板） */
export function DiffView({ diffText, filePath }: { diffText: string; filePath?: string }) {
  const lines = diffText.split("\n");
  return (
    <div className="diff-block">
      {filePath && <div className="diff-file">{filePath}</div>}
      <div className="diff-lines">
        {lines.map((line, i) => {
          let cls = "";
          if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
            cls = "meta";
          } else if (line.startsWith("@@")) {
            cls = "hunk";
          } else if (line.startsWith("+")) {
            cls = "add";
          } else if (line.startsWith("-")) {
            cls = "del";
          }
          return (
            <div key={i} className={`diff-line ${cls}`}>
              {line || " "}
            </div>
          );
        })}
      </div>
    </div>
  );
}