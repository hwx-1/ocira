import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Search } from "lucide-react";
import { parseDelimitedTable } from "../../lib/preview-types";

interface TablePreviewViewProps {
  source: string;
  delimiter?: "," | "\t";
  compact?: boolean;
}

/** CSV / TSV 表格预览：支持关键字过滤、按列排序与行数列数统计 */
export function TablePreviewView({ source, delimiter = ",", compact = false }: TablePreviewViewProps) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const parsed = useMemo(() => parseDelimitedTable(source, delimiter), [source, delimiter]);

  const displayedRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = q
      ? parsed.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : parsed.rows;
    if (sort) {
      const { col, dir } = sort;
      list = [...list].sort((a, b) => {
        const av = a[col] ?? "";
        const bv = b[col] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        const cmp =
          av !== "" && bv !== "" && Number.isFinite(an) && Number.isFinite(bn)
            ? an - bn
            : av.localeCompare(bv, "zh-CN");
        return dir === "asc" ? cmp : -cmp;
      });
    }
    return list;
  }, [parsed.rows, query, sort]);

  if (parsed.headers.length === 0) {
    return <div className="flex h-full items-center justify-center p-6 text-xs text-fg-muted">表格内容为空</div>;
  }

  const toggleSort = (col: number) => {
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, dir: "asc" };
      if (prev.dir === "asc") return { col, dir: "desc" };
      return null;
    });
  };

  return (
    <div className={`flex w-full min-w-0 flex-col ${compact ? "" : "h-full min-h-0"}`}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line/70 bg-subtle/40 px-3 py-1.5 text-[11px] text-fg-muted">
        <div className="flex items-center gap-2">
          <span>
            {displayedRows.length} / {parsed.totalRows} 行 · {parsed.headers.length} 列
          </span>
          {parsed.truncated && <span className="rounded bg-amber-bg px-1.5 py-0.5 text-[10px] text-amber">仅展示前 500 行</span>}
        </div>
        <label className="oc-field flex h-6 items-center gap-1.5 rounded-md px-2">
          <Search size={11} className="text-fg-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选表格内容…"
            className="oc-field-inner w-36 text-[11px]"
          />
        </label>
      </div>
      <div className={`min-h-0 flex-1 overflow-auto ${compact ? "max-h-[420px]" : ""}`}>
        <table className="w-full border-collapse text-left text-[12px]">
          <thead className="sticky top-0 z-10 bg-subtle text-fg">
            <tr>
              <th className="w-10 border-b border-r border-line/60 px-2 py-1.5 text-right font-code text-[10.5px] font-normal text-fg-faint">
                #
              </th>
              {parsed.headers.map((header, idx) => (
                <th key={idx} className="border-b border-line px-3 py-1.5 font-semibold whitespace-nowrap">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 hover:text-blue"
                    onClick={() => toggleSort(idx)}
                  >
                    <span>{header || `列 ${idx + 1}`}</span>
                    {sort?.col === idx && (sort.dir === "asc" ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map((row, rIdx) => (
              <tr key={rIdx} className="border-b border-line/50 hover:bg-hover/60">
                <td className="border-r border-line/40 px-2 py-1.5 text-right font-code text-[10.5px] text-fg-faint tabular-nums">
                  {rIdx + 1}
                </td>
                {parsed.headers.map((_, cIdx) => (
                  <td key={cIdx} className="max-w-[360px] px-3 py-1.5 align-top break-words text-fg">
                    {row[cIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
