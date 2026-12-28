// This reader runs only on the throwaway database created by check-memory-upgrade.
// Collect definitions and column flags, never SELECT any business rows here.
export function memorySchema(db) {
  const items = db.prepare(`SELECT type,name,tbl_name AS target,sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND
    (name LIKE '%memor%' OR tbl_name LIKE '%memor%' OR (type='trigger' AND sql LIKE '%memor%'))
    ORDER BY type,name`).all();
  const columns = db.prepare("SELECT name,type,pk,[notnull] AS required FROM pragma_table_xinfo(?) ORDER BY cid");
  return items.map(row => row.type !== "table" ? row : {
    ...row, columns: columns.all(row.name)
  });
}

const code = s => "`" + s + "`";
const column = c => c.name + " " + c.type + (c.required ? "!" : "") + (c.pk ? " #" + c.pk : "");
export function describeSchema(before, after, sqlite) {
  const counts = list => ["table", "index", "trigger"].map(t => list.filter(r => r.type === t).length).join(" / ");
  const lines = [
    "# 记忆相关 SQLite 结构差异", "",
    "由 `check-memory-upgrade.mjs <历史引擎入口> --schema` 生成。只统计旧引擎首次写入及切换新引擎后的结构，不含业务数据。",
    "", "本次历史入口对应 " + code(process.env.MEMORY_BASE_REV?.match(/^[a-f0-9]{40}$/u)?.[0] ?? "未指定版本") +
    "。两侧使用同一临时库和 SQLite " + sqlite + "，版本来自 Node 驱动。",
    "", "按对象名或目标表名含 memor 筛选，另含 SQL 涉及记忆的触发器。索引仅统计显式定义，排除 SQLite 自动索引。表、显式索引、触发器数量依次为 " + counts(before) + " → " + counts(after) + "。",
    "", "## 表和列", "", "列名后为 SQLite 声明类型。`!` 表示非空约束，`#` 后为主键中的序号。新增或移除的列单独标出。",
    "", "| 表 | 旧版保留列 | 新增列 | 移除列 |", "| --- | --- | --- | --- |"
  ];
  const pairs = type => {
    const filter = list => new Map(list.filter(r => r.type === type).map(r => [r.name, r]));
    const a = filter(before), b = filter(after);
    return [...new Set([...a.keys(), ...b.keys()])].sort().map(name => [name, a.get(name), b.get(name)]);
  };
  const fmt = cols => cols.map(c => code(column(c))).join("、") || "—";
  for (const [name, old, now] of pairs("table")) {
    const a = old?.columns ?? [], b = now?.columns ?? [];
    const has = (items, c) => items.some(k => column(k) === column(c));
    lines.push(`| ${code(name)} | ${fmt(a.filter(c => has(b,c)))} | ${fmt(b.filter(c => !has(a,c)))} | ${fmt(a.filter(c => !has(b,c)))} |`);
  }
  lines.push("", "## 显式索引和触发器", "", "“定义变化”按 SQL 原文比较，包含格式变更。", "",
    "| 类型 | 对象 | 目标表 | 结果 |", "| --- | --- | --- | --- |");
  for (const type of ["index","trigger"]) {
    for (const [name, old, now] of pairs(type)) {
      const change = !old ? "新增" : !now ? "移除" : old.sql === now.sql ? "保留" : "定义变化";
      lines.push(`| ${type} | ${code(name)} | ${code((now ?? old).target)} | ${change} |`);
    }
  }
  return lines.join("\n");
}
