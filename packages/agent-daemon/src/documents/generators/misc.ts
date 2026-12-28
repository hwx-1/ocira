import AdmZip from "adm-zip";
import type { DocumentSection } from "../generate.js";

export interface CalendarEventInput {
  summary: string;
  start: string;
  end?: string;
  description?: string;
  location?: string;
}

export interface ContactInput {
  name: string;
  org?: string;
  title?: string;
  phone?: string;
  email?: string;
  note?: string;
}

export interface SubtitleCueInput {
  start: string;
  end: string;
  text: string;
}

export interface BundleFileInput {
  name: string;
  content: string;
}

function cleanIcsText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll(";", "\\;").replaceAll(",", "\\,").replace(/\r?\n/g, "\\n");
}

function toIcsTimestamp(raw: string): string {
  const compact = raw.trim().replace(/[-:]/g, "");
  if (/^\d{8}T\d{6}Z?$/u.test(compact)) return compact;
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  }
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** Generate RFC 5545 iCalendar (.ics) file importable in Apple/Google/Outlook Calendar. */
export function makeIcs(title: string, sections: DocumentSection[], events?: CalendarEventInput[], rawContent?: string): Uint8Array {
  if (rawContent?.trim().includes("BEGIN:VCALENDAR")) {
    return new TextEncoder().encode(rawContent.trim().replace(/\r?\n/g, "\r\n") + "\r\n");
  }
  const list: CalendarEventInput[] = events?.length
    ? events
    : sections.map((s, idx) => ({
        summary: s.heading || `${title} #${idx + 1}`,
        start: new Date(Date.now() + idx * 3600_000).toISOString(),
        end: new Date(Date.now() + (idx + 1) * 3600_000).toISOString(),
        description: [...s.paragraphs, ...(s.bullets ?? [])].join("\n")
      }));
  if (!list.length) throw new Error("文档正文不能为空");
  const stamp = toIcsTimestamp(new Date().toISOString());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Ocira//Calendar Generator//CN",
    `X-WR-CALNAME:${cleanIcsText(title)}`
  ];
  list.forEach((ev, idx) => {
    const start = toIcsTimestamp(ev.start);
    const end = ev.end ? toIcsTimestamp(ev.end) : start;
    lines.push(
      "BEGIN:VEVENT",
      `UID:ocira-${Date.now()}-${idx}@ocira.local`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${start}`,
      `DTEND:${end}`,
      `SUMMARY:${cleanIcsText(ev.summary)}`,
      ...(ev.description ? [`DESCRIPTION:${cleanIcsText(ev.description)}`] : []),
      ...(ev.location ? [`LOCATION:${cleanIcsText(ev.location)}`] : []),
      "END:VEVENT"
    );
  });
  lines.push("END:VCALENDAR");
  return new TextEncoder().encode(lines.join("\r\n") + "\r\n");
}

/** Generate vCard 3.0 (.vcf) contacts file. */
export function makeVcf(title: string, sections: DocumentSection[], contacts?: ContactInput[], rawContent?: string): Uint8Array {
  if (rawContent?.trim().includes("BEGIN:VCARD")) {
    return new TextEncoder().encode(rawContent.trim().replace(/\r?\n/g, "\r\n") + "\r\n");
  }
  const list: ContactInput[] = contacts?.length
    ? contacts
    : sections.map(s => ({
        name: s.heading || title,
        note: [...s.paragraphs, ...(s.bullets ?? [])].join(" ")
      }));
  if (!list.length) throw new Error("文档正文不能为空");
  const blocks = list.map(c => [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${cleanIcsText(c.name)}`,
    `N:${cleanIcsText(c.name)};;;;`,
    ...(c.org ? [`ORG:${cleanIcsText(c.org)}`] : []),
    ...(c.title ? [`TITLE:${cleanIcsText(c.title)}`] : []),
    ...(c.phone ? [`TEL;TYPE=CELL:${c.phone.replace(/[\r\n]/g, "")}`] : []),
    ...(c.email ? [`EMAIL;TYPE=INTERNET:${c.email.replace(/[\r\n]/g, "")}`] : []),
    ...(c.note ? [`NOTE:${cleanIcsText(c.note)}`] : []),
    "END:VCARD"
  ].join("\r\n"));
  return new TextEncoder().encode(blocks.join("\r\n") + "\r\n");
}

function formatSubtitleTime(raw: string, dot: boolean): string {
  const cleaned = raw.trim().replace(dot ? "," : ".", dot ? "." : ",");
  return /^\d{2}:\d{2}:\d{2}[,.]\d{3}$/u.test(cleaned) ? cleaned : (dot ? "00:00:00.000" : "00:00:00,000");
}

function resolveSubtitles(sections: DocumentSection[], subtitles?: SubtitleCueInput[]): SubtitleCueInput[] {
  if (subtitles?.length) return subtitles;
  const lines = sections.flatMap(s => [...s.paragraphs, ...(s.bullets ?? [])]).filter(Boolean);
  return lines.map((text, idx) => {
    const startSec = idx * 4;
    const endSec = startSec + 3;
    const fmt = (sec: number) => {
      const h = String(Math.floor(sec / 3600)).padStart(2, "0");
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      return `${h}:${m}:${s},000`;
    };
    return { start: fmt(startSec), end: fmt(endSec), text };
  });
}

export function makeSrt(sections: DocumentSection[], subtitles?: SubtitleCueInput[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const cues = resolveSubtitles(sections, subtitles);
  if (!cues.length) throw new Error("文档正文不能为空");
  const blocks = cues.map((cue, idx) =>
    `${idx + 1}\n${formatSubtitleTime(cue.start, false)} --> ${formatSubtitleTime(cue.end, false)}\n${cue.text.trim()}`
  );
  return new TextEncoder().encode(blocks.join("\n\n") + "\n");
}

export function makeVtt(sections: DocumentSection[], subtitles?: SubtitleCueInput[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    const trimmed = rawContent.trim();
    return new TextEncoder().encode(trimmed.startsWith("WEBVTT") ? trimmed + "\n" : `WEBVTT\n\n${trimmed}\n`);
  }
  const cues = resolveSubtitles(sections, subtitles);
  if (!cues.length) throw new Error("文档正文不能为空");
  const blocks = cues.map(cue =>
    `${formatSubtitleTime(cue.start, true)} --> ${formatSubtitleTime(cue.end, true)}\n${cue.text.trim()}`
  );
  return new TextEncoder().encode(`WEBVTT\n\n${blocks.join("\n\n")}\n`);
}

function safeBundleName(raw: string, fallback: string, used: Set<string>): string {
  const normalized = raw
    .replaceAll("\\", "/")
    .split("/")
    .filter(part => part && part !== "." && part !== "..")
    .map(part => part.replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_").trim())
    .filter(Boolean)
    .join("/") || fallback;
  let candidate = normalized;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${normalized}_${n++}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Generate a multi-file ZIP bundle (e.g. Figma design kit or 3D multi-format kit). */
export function makeZip(title: string, sections: DocumentSection[], files?: BundleFileInput[]): Uint8Array {
  const zip = new AdmZip();
  const used = new Set<string>();
  const entries = files?.length
    ? files.slice(0, 32)
    : [{
        name: "README.md",
        content: [`# ${title}`, ...sections.flatMap(s => [
          ...(s.heading ? [`## ${s.heading}`] : []),
          ...s.paragraphs,
          ...(s.bullets ?? []).map(b => `- ${b}`)
        ])].join("\n\n") + "\n"
      }];
  if (!entries.length) throw new Error("压缩包内至少需要一个文件");
  for (const [idx, file] of entries.entries()) {
    const safePath = safeBundleName(file.name, `file_${idx + 1}.txt`, used);
    zip.addFile(safePath, Buffer.from(file.content, "utf8"));
  }
  return new Uint8Array(zip.toBuffer());
}
