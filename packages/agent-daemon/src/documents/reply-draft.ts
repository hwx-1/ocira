import type { DocumentSection } from "./generate.js";

/** Last resort for text-only replies. Never use process logs, partial streams or a bare delivery claim. */
export function replyDraft(reply: string, defaultTitle: string) {
  const text = reply.trim().replace(/^```(?:markdown|md)\s*\n([\s\S]+)\n```$/i, "$1").trim();
  if (text.length > 24_000 || /(?:^|\n)\s*(?:很抱歉|抱歉|无法|我(?:还|暂时|目前)?(?:无法|不能)|请(?:先|提供|确认|上传)|(?:sorry|i (?:can't|cannot)|please (?:provide|upload|confirm))\b)|(?:sandbox:|file:\/\/|artifact:|data:[^\s,]*;base64,)|[?？]$/iu.test(text)) return;
  const lines = text.split("\n");
  // A heading, a success message and a download URL still contain no usable draft.
  const content = lines.filter(line => !/^#{1,6}\s/u.test(line)).join("\n")
    .replace(/\[[^\]\n]*\]\([^\n)]+\)/g, "").trim();
  if (!content || (content.length < 100 && !content.includes("\n") && /^(?:[-*]\s*)?(?:已(?:经)?(?:生成|完成(?:文件|导出|下载|保存|[。！!]|$)|保存|创建|导出)|文件已|点击下载|download|file (?:generated|saved))/iu.test(content))) return;
  if (!lines.some(line => /^#{1,3}\s+\S|^[-*+]\s+\S|^\d+[.)]\s+\S|^\|.+\|$/.test(line)) &&
      (text.length < 120 || /(?:生成|保存|下载|创建|导出|已完成|generated|saved|download)/iu.test(text))) return;

  // Task answer normalization demotes H1 to H2. Consecutive headings still carry the title.
  const next = lines.slice(1).find(line => line.trim());
  const titleLine = /^#\s+(.{1,100})$/.exec(lines[0])
    ?? (next && /^#{2,3}\s/.test(next) ? /^##\s+(.{1,100})$/.exec(lines[0]) : null);
  const headings = titleLine && lines[0].startsWith("## ") && next?.startsWith("### ")
    ? /^#{2,3}\s+(.{1,120})$/ : /^#{1,2}\s+(.{1,120})$/;
  if (titleLine) lines.shift();
  const title = titleLine?.[1] ?? defaultTitle;
  const sections: DocumentSection[] = [];
  let section: DocumentSection = { paragraphs: [] };
  let buffer: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    const body = buffer.join("\n").trim();
    if (body) section.paragraphs.push(body);
    buffer = [];
  };
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || line.trim() === fence)) fence = fence ? undefined : marker;
    const heading = !fence && headings.exec(line);
    if (heading) {
      flush();
      if (section.heading || section.paragraphs.length) sections.push(section);
      section = { heading: heading[1], paragraphs: [] };
    } else if (!fence && !line.trim()) flush();
    else buffer.push(line);
  }
  flush();
  if (fence || !section.paragraphs.length) return;
  sections.push(section);
  if (sections.some(s => !s.paragraphs.length)) return;
  return { title, sections };
}
