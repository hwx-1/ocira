import { extractMarkdownTables, type DocumentTable } from "../excel.js";
import type { DocumentSection } from "../generate.js";

function safeDelimitedCell(raw: string, delimiter: string): string {
  const cleaned = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  const neutralized = /^[=+\-@]/u.test(cleaned) && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(cleaned)
    ? `'${cleaned}` : cleaned;
  if (neutralized.includes(delimiter) || neutralized.includes('"') || neutralized.includes("\n")) {
    return `"${neutralized.replaceAll('"', '""')}"`;
  }
  return neutralized;
}

function resolveRows(title: string, sections: DocumentSection[], tables?: DocumentTable[]): { headers: string[]; rows: string[][] } {
  if (tables?.length) {
    return { headers: tables[0].headers, rows: tables[0].rows };
  }
  for (const section of sections) {
    for (const p of section.paragraphs) {
      const parsed = extractMarkdownTables(p);
      if (parsed.length) return { headers: parsed[0].headers, rows: parsed[0].rows };
    }
  }
  const rows: string[][] = [];
  for (const [idx, s] of sections.entries()) {
    const label = s.heading || `章节 ${idx + 1}`;
    for (const p of s.paragraphs) rows.push([label, p]);
    for (const b of s.bullets ?? []) rows.push([label, b]);
  }
  return { headers: [title ? "分类" : "章节", "内容"], rows };
}

/** RFC 4180 CSV with UTF-8 BOM so Excel opens Chinese characters cleanly. */
export function makeCsv(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    const body = rawContent.trim().startsWith("\uFEFF") ? rawContent.trim() : `\uFEFF${rawContent.trim()}`;
    return new TextEncoder().encode(body + "\n");
  }
  const { headers, rows } = resolveRows(title, sections, tables);
  if (!headers.length && !rows.length) throw new Error("文档正文不能为空");
  const lines = [
    ...(headers.length ? [headers.map(c => safeDelimitedCell(c, ",")).join(",")] : []),
    ...rows.map(r => r.map(c => safeDelimitedCell(c, ",")).join(","))
  ];
  return new TextEncoder().encode("\uFEFF" + lines.join("\r\n") + "\r\n");
}

export function makeTsv(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const { headers, rows } = resolveRows(title, sections, tables);
  if (!headers.length && !rows.length) throw new Error("文档正文不能为空");
  const lines = [
    ...(headers.length ? [headers.map(c => safeDelimitedCell(c, "\t")).join("\t")] : []),
    ...rows.map(r => r.map(c => safeDelimitedCell(c, "\t")).join("\t"))
  ];
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

export function makeJson(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    try {
      const parsed = JSON.parse(rawContent.trim());
      return new TextEncoder().encode(JSON.stringify(parsed, null, 2) + "\n");
    } catch {
      throw new Error("文档内容不是合法的 JSON 格式");
    }
  }
  const payload = tables?.length
    ? { title, tables }
    : { title, sections };
  return new TextEncoder().encode(JSON.stringify(payload, null, 2) + "\n");
}

function yamlScalar(value: string): string {
  if (!value || /[:#\[\]{}&*!|>'"%@`\n]|^\s|\s$/u.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export function makeYaml(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const lines: string[] = [`title: ${yamlScalar(title)}`];
  if (tables?.length) {
    lines.push("tables:");
    for (const table of tables) {
      lines.push(`  - name: ${yamlScalar(table.name || title)}`);
      lines.push(`    headers: [${table.headers.map(yamlScalar).join(", ")}]`);
      lines.push("    rows:");
      for (const row of table.rows) lines.push(`      - [${row.map(yamlScalar).join(", ")}]`);
    }
  } else {
    lines.push("sections:");
    for (const section of sections) {
      lines.push(`  - heading: ${yamlScalar(section.heading || "")}`);
      if (section.paragraphs.length) {
        lines.push("    paragraphs:");
        for (const p of section.paragraphs) lines.push(`      - ${yamlScalar(p)}`);
      }
      if (section.bullets?.length) {
        lines.push("    bullets:");
        for (const b of section.bullets) lines.push(`      - ${yamlScalar(b)}`);
      }
    }
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function makeXml(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    const trimmed = rawContent.trim();
    if (!trimmed.startsWith("<")) throw new Error("文档内容不是合法的 XML 格式");
    return new TextEncoder().encode(trimmed + "\n");
  }
  const parts = [`<?xml version="1.0" encoding="UTF-8"?>`, `<document title="${escapeXml(title)}">`];
  for (const section of sections) {
    parts.push(`  <section heading="${escapeXml(section.heading || "")}">`);
    for (const p of section.paragraphs) parts.push(`    <paragraph>${escapeXml(p)}</paragraph>`);
    for (const b of section.bullets ?? []) parts.push(`    <item>${escapeXml(b)}</item>`);
    parts.push("  </section>");
  }
  for (const table of tables ?? []) {
    parts.push(`  <table name="${escapeXml(table.name || "")}">`);
    parts.push(`    <headers>${table.headers.map(h => `<cell>${escapeXml(h)}</cell>`).join("")}</headers>`);
    for (const row of table.rows) parts.push(`    <row>${row.map(c => `<cell>${escapeXml(c)}</cell>`).join("")}</row>`);
    parts.push("  </table>");
  }
  parts.push("</document>");
  return new TextEncoder().encode(parts.join("\n") + "\n");
}

export function makeToml(title: string, sections: DocumentSection[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const lines = [`title = ${JSON.stringify(title)}`, ""];
  sections.forEach((section, idx) => {
    lines.push("[[sections]]");
    lines.push(`heading = ${JSON.stringify(section.heading || `Section ${idx + 1}`)}`);
    lines.push(`paragraphs = [${section.paragraphs.map(p => JSON.stringify(p)).join(", ")}]`);
    if (section.bullets?.length) {
      lines.push(`bullets = [${section.bullets.map(b => JSON.stringify(b)).join(", ")}]`);
    }
    lines.push("");
  });
  return new TextEncoder().encode(lines.join("\n").trim() + "\n");
}

function sqlIdent(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
  return cleaned && /^[a-z_]/.test(cleaned) ? cleaned : fallback;
}

function sqlLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return trimmed;
  return `'${trimmed.replaceAll("'", "''")}'`;
}

export function makeSql(title: string, sections: DocumentSection[], tables?: DocumentTable[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  if (tables?.length) {
    const stmts: string[] = [`-- ${title}`];
    tables.forEach((table, idx) => {
      const tableName = sqlIdent(table.name || title, `table_${idx + 1}`);
      const cols = table.headers.map((h, ci) => sqlIdent(h, `col_${ci + 1}`));
      stmts.push(`CREATE TABLE ${tableName} (\n  ${cols.map(c => `${c} TEXT`).join(",\n  ")}\n);`);
      for (const row of table.rows) {
        const vals = cols.map((_, ci) => sqlLiteral(row[ci] ?? ""));
        stmts.push(`INSERT INTO ${tableName} (${cols.join(", ")}) VALUES (${vals.join(", ")});`);
      }
    });
    return new TextEncoder().encode(stmts.join("\n\n") + "\n");
  }
  const body = sections.flatMap(s => [
    ...(s.heading ? [`-- ${s.heading}`] : []),
    ...s.paragraphs,
    ...(s.bullets ?? []).map(b => `-- ${b}`)
  ]).join("\n\n");
  if (!body.trim()) throw new Error("文档正文不能为空");
  return new TextEncoder().encode(`-- ${title}\n\n${body.trim()}\n`);
}
