"use client";

export function DiffViewer({ diffText }: { diffText: string }) {
  const lines = diffText.split("\n");

  return (
    <div className="my-2 overflow-x-auto rounded-lg border border-border bg-background font-mono text-caption leading-relaxed">
      {lines.map((line, idx) => {
        let rowClass = "text-muted-foreground px-3 py-0.5";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          rowClass = "bg-emerald-50 text-emerald-800 px-3 py-0.5";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          rowClass = "bg-red-50 text-red-700 px-3 py-0.5";
        } else if (line.startsWith("@@")) {
          rowClass = "bg-surface text-foreground-secondary px-3 py-0.5";
        }
        return (
          <div key={idx} className={`whitespace-pre ${rowClass}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}