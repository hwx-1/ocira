import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  Document, HeadingLevel, Packer, Paragraph, TextRun
} from "docx";
import pptxgen from "pptxgenjs";
import { PDFDocument, rgb, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

export type DocumentFormat = "md" | "docx" | "pptx" | "pdf";
export interface DocumentSection {
  heading?: string;
  paragraphs: string[];
  bullets?: string[];
}
export interface DocumentInput {
  format: DocumentFormat;
  title: string;
  sections: DocumentSection[];
}

const MAX_SECTIONS = 24;
const MAX_ITEMS = 30;
const MAX_CONTENT_LENGTH = 40_000;
const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const displayFont = "Arial";
const eastAsianFont = "Microsoft YaHei";
const INK = "20283D";
const ACCENT = "325FCE";

function clean(input: string, max: number): string {
  if (input.length > max) throw new Error("文档字段超过长度上限");
  // XML 1.0 and PDF cannot represent these controls or unpaired surrogates.
  return input.replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, "").trim();
}

function normalize(input: DocumentInput): { title: string; sections: DocumentSection[] } {
  const title = clean(input.title, 120);
  if (!title) throw new Error("文档需要标题");
  if (input.sections.length > MAX_SECTIONS) throw new Error("文档章节过多");
  let total = title.length;
  const sections = input.sections.map((section) => {
    if (section.paragraphs.length > MAX_ITEMS || (section.bullets?.length ?? 0) > MAX_ITEMS) {
      throw new Error("文档章节条目过多");
    }
    const heading = clean(section.heading ?? "", 160);
    const paragraphs = section.paragraphs.map((text) => clean(text, 4_000)).filter(Boolean);
    const bullets = (section.bullets ?? []).map((text) => clean(text, 2_000)).filter(Boolean);
    total += heading.length + [...paragraphs, ...bullets].reduce((sum, text) => sum + text.length, 0);
    return { heading, paragraphs, bullets };
  }).filter(({ heading, paragraphs, bullets }) => heading || paragraphs.length || bullets.length);
  if (total > MAX_CONTENT_LENGTH) throw new Error("文档正文超过 40000 字符");
  if (sections.length === 0) throw new Error("文档需要正文");
  return { title, sections };
}

function wrap(text: string, maximum: number, width: (text: string) => number): string[] {
  const lines: string[] = [];
  for (const physicalLine of text.split("\n")) {
    let current = "";
    let currentWidth = 0;
    const add = (textPart: string, partWidth: number) => {
      if (current && currentWidth + partWidth > maximum) {
        lines.push(current.trimEnd());
        current = "";
        currentWidth = 0;
      }
      if (!current && !textPart.trim()) return;
      current += textPart;
      currentWidth += partWidth;
    };
    for (const { segment } of wordSegmenter.segment(physicalLine)) {
      const partWidth = width(segment);
      if (partWidth > maximum) {
        for (const char of segment) add(char, width(char));
      } else {
        add(segment, partWidth);
      }
    }
    if (current || !physicalLine.trim()) lines.push(current.trimEnd());
  }
  return lines;
}

async function makeWord(title: string, sections: DocumentSection[]): Promise<Uint8Array> {
  const p = (text: string, heading?: typeof HeadingLevel.TITLE | typeof HeadingLevel.HEADING_1, bullet = false) =>
    new Paragraph({
      children: text.split("\n").map((line, index) => new TextRun({
        text: line,
        ...(index > 0 ? { break: 1 } : {}),
        font: { ascii: displayFont, hAnsi: displayFont, eastAsia: eastAsianFont, cs: displayFont },
        color: heading ? ACCENT : INK
      })),
      heading,
      ...(bullet ? { bullet: { level: 0 } } : {}),
      ...(heading ? { keepNext: true, keepLines: true } : {}),
      spacing: { after: heading ? 200 : 140, line: 320 }
    });
  const document = new Document({
    title,
    creator: "Ocira",
    sections: [{
      properties: { page: { margin: { top: 1000, bottom: 1000, left: 1100, right: 1100 } } },
      children: [
        p(title, HeadingLevel.TITLE),
        ...sections.flatMap(({ heading, paragraphs, bullets = [] }) => [
          ...(heading ? [p(heading, HeadingLevel.HEADING_1)] : []),
          ...paragraphs.map((text) => p(text)),
          ...bullets.map((text) => p(text, undefined, true))
        ])
      ]
    }]
  });
  return Packer.toBuffer(document);
}

function slideWidth(text: string): number {
  // Conservative width estimate before native editable text rendering.
  return [...text].reduce((total, char) => total + (/^[\x00-\x7F]$/.test(char) ? 1 : 2), 0);
}

async function makeSlides(title: string, sections: DocumentSection[]): Promise<Uint8Array> {
  // The published CJS .d.ts is wrapped by NodeNext, while the ESM default is the constructor.
  const Pptx = pptxgen as unknown as typeof import("pptxgenjs").default;
  const pptx = new Pptx();
  pptx.layout = "LAYOUT_WIDE";
  pptx.title = title;
  pptx.author = "Ocira";
  const width = 13.3333;
  const textBox = { x: 0.72, w: 11.88, margin: 0, fontFace: displayFont, lang: "zh-CN", valign: "middle" as const, color: INK };
  const cover = pptx.addSlide();
  cover.background = { color: "EDF3FF" };
  cover.addText(wrap(title, 50, slideWidth).join("\n"), {
    ...textBox, y: 1.22, h: 5.08, fontSize: 30, bold: true, color: "1F3F8D", fit: "shrink"
  });
  let slideNumber = 1;
  for (const [index, section] of sections.entries()) {
    const headingLines = wrap(section.heading || "章节 " + (index + 1), 58, slideWidth);
    const label = headingLines.slice(0, 2).join("\n");
    const rows: { text: string; bullet?: boolean; indent?: boolean }[] = headingLines.slice(2).map((text) => ({ text }));
    for (const text of section.paragraphs) {
      if (rows.length) rows.push({ text: "" });
      rows.push(...wrap(text, 76, slideWidth).map((line) => ({ text: line })));
    }
    for (const text of section.bullets ?? []) {
      rows.push(...wrap(text, 70, slideWidth).map((line, i) => ({ text: line, bullet: i === 0, indent: i > 0 })));
    }
    let cursor = 0;
    do {
      const slide = pptx.addSlide();
      slide.background = { color: "FFFFFF" };
      slide.addShape(pptx.ShapeType.rect, {
        x: 0, y: 0, w: width, h: 0.09,
        line: { color: ACCENT, transparency: 100 }, fill: { color: ACCENT }
      });
      slide.addText(label, { ...textBox, y: 0.39, h: 1.24, fontSize: 25, bold: true, color: "1F3F8D", fit: "shrink" });
      let y = 1.94;
      while (cursor < rows.length && y < 6.79) {
        const row = rows[cursor++];
        if (!row.text) {
          if (y > 1.94) y += 0.15;
          continue;
        }
        slide.addText(row.text, {
          ...textBox, y, h: 0.30, fontSize: 17,
          ...(row.indent ? { x: 1.02, w: 11.57 } : {}),
          ...(row.bullet ? { bullet: { indent: 16 } } : {}),
          fit: "shrink"
        });
        y += 0.35;
      }
      slide.addText(String(++slideNumber), {
        x: 12.04, y: 7.06, w: 0.55, h: 0.23,
        fontSize: 9, color: "59627A", align: "right", margin: 0
      });
    } while (cursor < rows.length);
  }
  const bytes = await pptx.write({ outputType: "uint8array", compression: true });
  if (!(bytes instanceof Uint8Array)) throw new Error("PPTX 生成失败");
  return bytes;
}

const NODE_FONT = "@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf";
let pdfFontBytes: Promise<Uint8Array> | undefined;
function readPdfFont(): Promise<Uint8Array> {
  // Bun compile embeds only the regular face as a virtual file. Node dev
  // resolves the same face from the pinned package instead.
  pdfFontBytes ??= (async () => {
    if (process.versions.bun) {
      const { default: fontPath } = await import(
        "@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf",
        { with: { type: "file" } }
      );
      return readFile(fontPath);
    }
    return readFile(createRequire(import.meta.url).resolve(NODE_FONT));
  })().catch((error: unknown) => {
    pdfFontBytes = undefined;
    throw error;
  });
  return pdfFontBytes;
}

async function makePdf(title: string, sections: DocumentSection[]): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.setTitle(title);
  document.setCreator("Ocira");
  document.setLanguage("zh-CN");
  document.registerFontkit(fontkit);
  const font = await document.embedFont(await readPdfFont(), { subset: true });
  // Catch unrepresentable emoji/characters rather than encoding invisible .notdef glyphs.
  const coverage = new Set(font.getCharacterSet());
  const textInputs = [title, ...sections.flatMap(({ heading, paragraphs, bullets = [] }) =>
    [heading ?? "", ...paragraphs, ...bullets])];
  const missing = new Set<string>();
  for (const text of textInputs) {
    for (const ch of text) {
      if (ch !== "\n" && !coverage.has(ch.codePointAt(0)!)) missing.add(ch);
    }
  }
  if (missing.size > 0) {
    const sample = [...missing].slice(0, 6).map((c) => "U+" + c.codePointAt(0)!.toString(16).toUpperCase()).join("、");
    throw new Error("PDF 字体不支持部分字符（" + sample + "）。请移除这些字符，或改为导出 Word / PPT。");
  }

  const paper: [number, number] = [595.28, 841.89];
  const margin = 56;
  const ink = rgb(0.13, 0.16, 0.24);
  const accent = rgb(0.16, 0.31, 0.65);
  let page: PDFPage;
  let y = 0;
  const newPage = () => {
    page = document.addPage(paper);
    const footer = String(document.getPageCount());
    page.drawText(footer, {
      font, size: 9, x: paper[0] - margin - font.widthOfTextAtSize(footer, 9),
      y: 29, color: rgb(0.33, 0.38, 0.47)
    });
    y = paper[1] - margin;
  };

  function block(text: string, size: number, options: { heading?: boolean; bullet?: boolean; after: number }) {
    const lineHeight = size * 1.55;
    const inset = options.bullet ? 16 : 0;
    const available = paper[0] - margin * 2 - inset - 3;
    const width = (value: string) => font.widthOfTextAtSize(value, size);
    const lines = wrap(text, available, width);
    // Keep a section heading with the next body row where practical.
    if (options.heading && y - (lines.length + 1) * lineHeight < margin) newPage();
    lines.forEach((line, index) => {
      if (y - lineHeight < margin) newPage();
      if (options.bullet && index === 0) {
        page.drawCircle({ x: margin + 5, y: y - 9, size: 1.8, color: ink });
      }
      if (line) page.drawText(line, { font, size, x: margin + inset, y: y - size, color: options.heading ? accent : ink });
      y -= lineHeight;
    });
    y -= options.after;
  }

  newPage();
  block(title, 24, { heading: true, after: 18 });
  for (const { heading, paragraphs, bullets = [] } of sections) {
    if (heading) block(heading, 16, { heading: true, after: 7 });
    for (const text of paragraphs) block(text, 11.5, { after: 8 });
    for (const text of bullets) block(text, 11.5, { bullet: true, after: 3 });
    y -= 12;
  }
  return document.save();
}

export async function generateDocument(input: DocumentInput): Promise<Uint8Array> {
  const { title, sections } = normalize(input);
  switch (input.format) {
    case "md": {
      const blocks = [`# ${title}`];
      for (const { heading, paragraphs, bullets } of sections) {
        if (heading) blocks.push(`## ${heading}`);
        blocks.push(...paragraphs);
        if (bullets?.length) blocks.push(bullets.map(text => "- " + text.replaceAll("\n", "\n  ")).join("\n"));
      }
      return new TextEncoder().encode(blocks.join("\n\n") + "\n");
    }
    case "docx": return makeWord(title, sections);
    case "pptx": return makeSlides(title, sections);
    case "pdf": return makePdf(title, sections);
    default: throw new Error("未支持的文档格式");
  }
}
