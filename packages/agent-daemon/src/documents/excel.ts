import AdmZip from "adm-zip";
import type { DocumentSection } from "./generate.js";

export interface DocumentTable {
  name?: string;
  headers: string[];
  rows: string[][];
}

const MAX_SHEETS = 12;
const MAX_ROWS = 500;
const MAX_COLS = 32;
const MAX_CELL_CHARS = 2_000;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function cleanCell(raw: string): string {
  const value = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, "")
    .trim();
  return value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value;
}

/** Neutralize spreadsheet formula injection on untrusted string cells. */
function safeCellText(value: string): string {
  return /^[=+\-@]/u.test(value) ? `'${value}` : value;
}

function columnName(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function sanitizeSheetName(raw: string | undefined, index: number, used: Set<string>): string {
  const cleaned = (raw ?? "")
    .replace(/[\\/*?:[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31) || `Sheet${index + 1}`;
  let candidate = cleaned;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tag = ` ${suffix++}`;
    candidate = cleaned.slice(0, 31 - tag.length) + tag;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Parse standard Markdown pipe tables inside text paragraphs into structured tables. */
export function extractMarkdownTables(text: string): DocumentTable[] {
  const lines = text.split(/\r?\n/);
  const tables: DocumentTable[] = [];
  let i = 0;
  const splitRow = (line: string) =>
    line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cleanCell(cell));
  const isSeparator = (line: string) =>
    /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/u.test(line.trim());

  while (i < lines.length - 1) {
    if (lines[i].includes("|") && isSeparator(lines[i + 1])) {
      const headers = splitRow(lines[i]);
      if (headers.length >= 2 && headers.some(Boolean)) {
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const cells = splitRow(lines[i]);
          if (cells.some(Boolean)) rows.push(cells);
          i++;
        }
        if (rows.length > 0) tables.push({ headers, rows });
        continue;
      }
    }
    i++;
  }
  return tables;
}

function normalizeTables(title: string, sections: DocumentSection[], explicitTables?: DocumentTable[]): DocumentTable[] {
  const sheets: DocumentTable[] = [];
  if (explicitTables?.length) {
    for (const table of explicitTables.slice(0, MAX_SHEETS)) {
      const headers = table.headers.slice(0, MAX_COLS).map(cleanCell);
      const rows = table.rows.slice(0, MAX_ROWS).map(row => row.slice(0, MAX_COLS).map(cleanCell));
      if (headers.some(Boolean) || rows.some(r => r.some(Boolean))) {
        sheets.push({ name: table.name, headers, rows });
      }
    }
  }
  if (sheets.length > 0) return sheets;

  // Try extracting structured Markdown tables from section paragraphs first.
  for (const section of sections) {
    for (const paragraph of section.paragraphs) {
      for (const parsed of extractMarkdownTables(paragraph)) {
        if (sheets.length < MAX_SHEETS) {
          sheets.push({ name: section.heading || title, headers: parsed.headers, rows: parsed.rows });
        }
      }
    }
  }
  if (sheets.length > 0) return sheets;

  // Fallback: render structured sections as a clean summary worksheet.
  const rows: string[][] = [];
  for (const [idx, section] of sections.entries()) {
    const label = section.heading || `章节 ${idx + 1}`;
    for (const paragraph of section.paragraphs) rows.push([label, cleanCell(paragraph)]);
    for (const bullet of section.bullets ?? []) rows.push([label, `• ${cleanCell(bullet)}`]);
  }
  if (rows.length === 0) throw new Error("文档正文不能为空");
  return [{ name: title, headers: ["章节", "内容"], rows: rows.slice(0, MAX_ROWS) }];
}

function renderCell(col: number, row: number, raw: string, isHeader: boolean): string {
  const ref = `${columnName(col)}${row}`;
  const style = isHeader ? 1 : 2;
  const trimmed = cleanCell(raw);
  if (!isHeader && /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/u.test(trimmed)) {
    return `<c r="${ref}" s="${style}" t="n"><v>${trimmed}</v></c>`;
  }
  const safe = escapeXml(safeCellText(trimmed));
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${safe}</t></is></c>`;
}

function estimateColWidth(values: string[]): number {
  let max = 10;
  for (const value of values) {
    for (const line of value.split("\n")) {
      const width = [...line].reduce((sum, ch) => sum + (/^[\x00-\x7F]$/.test(ch) ? 1 : 2), 0);
      if (width + 3 > max) max = width + 3;
    }
  }
  return Math.min(max, 56);
}

function buildWorksheetXml(table: DocumentTable): string {
  const colCount = Math.max(
    table.headers.length,
    ...table.rows.map(r => r.length),
    1
  );
  const allRows: Array<{ cells: string[]; header: boolean }> = [];
  if (table.headers.some(Boolean)) allRows.push({ cells: table.headers, header: true });
  for (const row of table.rows) allRows.push({ cells: row, header: false });

  const colsXml: string[] = [];
  for (let c = 0; c < colCount; c++) {
    const colValues = allRows.map(r => r.cells[c] ?? "");
    const width = estimateColWidth(colValues);
    colsXml.push(`<col min="${c + 1}" max="${c + 1}" width="${width}" customWidth="1"/>`);
  }

  const rowsXml = allRows.map((entry, idx) => {
    const r = idx + 1;
    const cellsXml = Array.from({ length: colCount }, (_, c) =>
      renderCell(c, r, entry.cells[c] ?? "", entry.header)
    ).join("");
    return `<row r="${r}">${cellsXml}</row>`;
  }).join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cols>${colsXml.join("")}</cols>` +
    `<sheetData>${rowsXml}</sheetData>` +
    `</worksheet>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><color rgb="FF20283D"/><name val="Arial"/></font>
    <font><b/><sz val="11"/><color rgb="FF1F3F8D"/><name val="Arial"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEDF3FF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD6DFEE"/></left>
      <right style="thin"><color rgb="FFD6DFEE"/></right>
      <top style="thin"><color rgb="FFD6DFEE"/></top>
      <bottom style="thin"><color rgb="FFD6DFEE"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
  </cellXfs>
</styleSheet>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

/** Build a standards-compliant OOXML .xlsx workbook in memory with zero extra dependencies. */
export async function makeExcel(
  title: string,
  sections: DocumentSection[],
  tables?: DocumentTable[]
): Promise<Uint8Array> {
  const sheets = normalizeTables(title, sections, tables);
  const usedNames = new Set<string>();
  const zip = new AdmZip();

  const sheetEntries = sheets.map((sheet, index) => {
    const name = sanitizeSheetName(sheet.name, index, usedNames);
    const id = index + 1;
    const relId = `rId${id}`;
    const target = `worksheets/sheet${id}.xml`;
    zip.addFile(`xl/${target}`, Buffer.from(buildWorksheetXml(sheet), "utf8"));
    return { id, relId, name, target };
  });

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetEntries.map(s => `<Override PartName="/xl/${s.target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("\n  ")}
</Types>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheetEntries.map(s => `<sheet name="${escapeXml(s.name)}" sheetId="${s.id}" r:id="${s.relId}"/>`).join("\n    ")}
  </sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetEntries.map(s => `<Relationship Id="${s.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.target}"/>`).join("\n  ")}
  <Relationship Id="rId${sheetEntries.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  zip.addFile("[Content_Types].xml", Buffer.from(contentTypes, "utf8"));
  zip.addFile("_rels/.rels", Buffer.from(ROOT_RELS_XML, "utf8"));
  zip.addFile("xl/workbook.xml", Buffer.from(workbookXml, "utf8"));
  zip.addFile("xl/_rels/workbook.xml.rels", Buffer.from(workbookRels, "utf8"));
  zip.addFile("xl/styles.xml", Buffer.from(STYLES_XML, "utf8"));

  return new Uint8Array(zip.toBuffer());
}
