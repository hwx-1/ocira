import AdmZip from "adm-zip";
import type { DocumentSection } from "../generate.js";

export interface DiagramNode {
  id: string;
  label: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  color?: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface DiagramInput {
  nodes: DiagramNode[];
  edges?: DiagramEdge[];
}

export interface MindMapNode {
  text: string;
  children?: MindMapNode[];
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function sanitizeSvg(svg: string): string {
  // Strip executable script tags and inline event handlers to keep SVG safe for preview & Figma import.
  return svg
    .replace(/<script\b[\s\S]*?<\/script>/giu, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
    .replace(/javascript:/giu, "");
}

/** Generate a validated, Figma/Illustrator-importable SVG vector graphic. */
export function makeSvg(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  const trimmed = rawContent?.trim();
  if (trimmed && /<svg\b/iu.test(trimmed)) {
    const start = trimmed.search(/<svg\b/iu);
    const end = trimmed.toLowerCase().lastIndexOf("</svg>");
    if (end < 0) throw new Error("文档 SVG 内容缺少闭合标签 </svg>");
    let svg = sanitizeSvg(trimmed.slice(start, end + 6));
    if (!/\bxmlns\s*=/iu.test(svg)) {
      svg = svg.replace(/<svg\b/iu, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    return new TextEncoder().encode(svg + "\n");
  }
  const nodes = resolveDiagram(title, sections, diagram);
  const cols = Math.min(3, Math.max(1, nodes.nodes.length));
  const rows = Math.ceil(nodes.nodes.length / cols);
  const width = Math.max(640, cols * 240 + 80);
  const height = Math.max(360, rows * 120 + 120);

  const positioned = layoutDiagram(nodes);
  const byId = new Map(positioned.nodes.map(n => [n.id, n]));
  const edgesXml = (positioned.edges ?? []).map(edge => {
    const src = byId.get(edge.from);
    const dst = byId.get(edge.to);
    if (!src || !dst) return "";
    const x1 = src.x + src.width / 2;
    const y1 = src.y + src.height / 2;
    const x2 = dst.x + dst.width / 2;
    const y2 = dst.y + dst.height / 2;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2 - 6;
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#4A6FA5" stroke-width="2" marker-end="url(#arrow)"/>` +
      (edge.label ? `<text x="${mx}" y="${my}" text-anchor="middle" font-size="12" fill="#475569">${escapeXml(edge.label)}</text>` : "");
  }).join("\n  ");

  const nodesXml = positioned.nodes.map(node => {
    const fill = node.color || "#EDF3FF";
    return `<g id="${escapeXml(node.id)}">` +
      `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="12" fill="${escapeXml(fill)}" stroke="#325FCE" stroke-width="1.5"/>` +
      `<text x="${node.x + node.width / 2}" y="${node.y + node.height / 2 + 5}" text-anchor="middle" font-size="14" font-weight="600" fill="#1F3F8D">${escapeXml(node.label)}</text>` +
      `</g>`;
  }).join("\n  ");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 0 L 10 5 L 0 10 z" fill="#4A6FA5"/>
    </marker>
  </defs>
  <rect width="100%" height="100%" fill="#FFFFFF"/>
  <text x="40" y="42" font-size="20" font-weight="700" fill="#20283D">${escapeXml(title)}</text>
  ${edgesXml}
  ${nodesXml}
</svg>\n`;
  return new TextEncoder().encode(svg);
}

/** Generate W3C Design Tokens JSON (.tokens.json) directly importable into Figma Variables / Tokens Studio. */
export function makeDesignTokens(title: string, sections: DocumentSection[], rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    try {
      const parsed = JSON.parse(rawContent.trim());
      return new TextEncoder().encode(JSON.stringify(parsed, null, 2) + "\n");
    } catch {
      throw new Error("文档 Design Tokens 不是合法的 JSON 格式");
    }
  }
  // Extract named or anonymous hex colors mentioned in sections, or emit a clean baseline design system.
  const text = sections.flatMap(s => [s.heading ?? "", ...s.paragraphs, ...(s.bullets ?? [])]).join("\n");
  const colorGroup: Record<string, { $type: "color"; $value: string }> = {};
  const namedColorRe = /([a-zA-Z][\w-]{0,31})\s*[:=]\s*(#[0-9a-fA-F]{6})\b/g;
  const seenHex = new Set<string>();
  for (const match of text.matchAll(namedColorRe)) {
    const key = match[1].toLowerCase();
    const hex = match[2].toLowerCase();
    if (!colorGroup[key]) {
      colorGroup[key] = { $type: "color", $value: hex };
      seenHex.add(hex);
    }
  }
  const hexes = [...new Set((text.match(/#[0-9a-fA-F]{6}\b/g) ?? []).map(h => h.toLowerCase()))]
    .filter(h => !seenHex.has(h));
  hexes.slice(0, 16).forEach((hex, idx) => {
    colorGroup[`swatch-${idx + 1}`] = { $type: "color", $value: hex };
  });
  if (Object.keys(colorGroup).length === 0) {
    colorGroup.primary = { $type: "color", $value: "#325fce" };
    colorGroup.surface = { $type: "color", $value: "#ffffff" };
    colorGroup.subtle = { $type: "color", $value: "#edf3ff" };
    colorGroup.ink = { $type: "color", $value: "#20283d" };
  }
  const tokens = {
    $description: `${title} - W3C Design Tokens (Figma Variables / Tokens Studio compatible)`,
    color: colorGroup,
    spacing: {
      xs: { $type: "dimension", $value: "4px" },
      sm: { $type: "dimension", $value: "8px" },
      md: { $type: "dimension", $value: "16px" },
      lg: { $type: "dimension", $value: "24px" }
    },
    radius: {
      sm: { $type: "dimension", $value: "6px" },
      md: { $type: "dimension", $value: "12px" },
      lg: { $type: "dimension", $value: "16px" }
    }
  };
  return new TextEncoder().encode(JSON.stringify(tokens, null, 2) + "\n");
}

function resolveDiagram(title: string, sections: DocumentSection[], diagram?: DiagramInput): DiagramInput {
  if (diagram?.nodes?.length) return diagram;
  const nodes: DiagramNode[] = sections.map((s, idx) => ({
    id: `n${idx + 1}`,
    label: (s.heading || s.paragraphs[0] || `步骤 ${idx + 1}`).slice(0, 48)
  }));
  if (nodes.length === 0) nodes.push({ id: "n1", label: title });
  const edges: DiagramEdge[] = nodes.slice(0, -1).map((n, idx) => ({ from: n.id, to: nodes[idx + 1].id }));
  return { nodes, edges };
}

function layoutDiagram(diagram: DiagramInput) {
  const cols = Math.min(3, Math.max(1, diagram.nodes.length));
  const nodes = diagram.nodes.map((node, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    return {
      ...node,
      x: node.x ?? 40 + col * 240,
      y: node.y ?? 76 + row * 120,
      width: node.width ?? 180,
      height: node.height ?? 64
    };
  });
  return { nodes, edges: diagram.edges ?? [] };
}

/** Generate a real diagrams.net (.drawio) mxfile XML editable in draw.io & VS Code. */
export function makeDrawio(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  const trimmed = rawContent?.trim();
  if (trimmed && /<mxfile\b/iu.test(trimmed)) return new TextEncoder().encode(trimmed + "\n");
  const laid = layoutDiagram(resolveDiagram(title, sections, diagram));
  const cellIds = new Map<string, string>();
  let nextId = 2;
  const cells: string[] = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];

  for (const node of laid.nodes) {
    const cid = String(nextId++);
    cellIds.set(node.id, cid);
    const fill = node.color || "#dae8fc";
    cells.push(
      `<mxCell id="${cid}" value="${escapeXml(node.label)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=${escapeXml(fill)};strokeColor=#6c8ebf;" vertex="1" parent="1">` +
      `<mxGeometry x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" as="geometry"/>` +
      `</mxCell>`
    );
  }
  for (const edge of laid.edges) {
    const src = cellIds.get(edge.from);
    const dst = cellIds.get(edge.to);
    if (!src || !dst) continue;
    const cid = String(nextId++);
    cells.push(
      `<mxCell id="${cid}" value="${escapeXml(edge.label || "")}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;" edge="1" parent="1" source="${src}" target="${dst}">` +
      `<mxGeometry relative="1" as="geometry"/>` +
      `</mxCell>`
    );
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="Ocira" modified="${new Date().toISOString()}" type="device">
  <diagram id="diagram-1" name="${escapeXml(title)}">
    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827">
      <root>
        ${cells.join("\n        ")}
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>\n`;
  return new TextEncoder().encode(xml);
}

/** Generate a real Excalidraw v2 JSON file (.excalidraw). */
export function makeExcalidraw(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  const trimmed = rawContent?.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.type === "excalidraw") return new TextEncoder().encode(JSON.stringify(parsed, null, 2) + "\n");
    } catch { /* fall through */ }
  }
  const laid = layoutDiagram(resolveDiagram(title, sections, diagram));
  const byId = new Map(laid.nodes.map(n => [n.id, n]));
  const elements: Record<string, unknown>[] = [];
  let seed = 1001;

  for (const node of laid.nodes) {
    const rectId = `rect_${node.id}`;
    const textId = `text_${node.id}`;
    elements.push({
      id: rectId, type: "rectangle", x: node.x, y: node.y, width: node.width, height: node.height,
      angle: 0, strokeColor: "#1e1e1e", backgroundColor: node.color || "#a5d8ff", fillStyle: "solid",
      strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      roundness: { type: 3 }, seed: seed++, version: 1, versionNonce: seed++, isDeleted: false,
      boundElements: [{ id: textId, type: "text" }]
    });
    elements.push({
      id: textId, type: "text", x: node.x + 12, y: node.y + node.height / 2 - 12, width: node.width - 24, height: 24,
      angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 1, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      seed: seed++, version: 1, versionNonce: seed++, isDeleted: false,
      text: node.label, fontSize: 16, fontFamily: 1, textAlign: "center", verticalAlign: "middle",
      containerId: rectId, originalText: node.label
    });
  }
  for (const [idx, edge] of laid.edges.entries()) {
    const src = byId.get(edge.from);
    const dst = byId.get(edge.to);
    if (!src || !dst) continue;
    const startX = src.x + src.width / 2;
    const startY = src.y + src.height / 2;
    const dx = (dst.x + dst.width / 2) - startX;
    const dy = (dst.y + dst.height / 2) - startY;
    elements.push({
      id: `arrow_${idx}`, type: "arrow", x: startX, y: startY, width: Math.abs(dx), height: Math.abs(dy),
      angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
      seed: seed++, version: 1, versionNonce: seed++, isDeleted: false,
      points: [[0, 0], [dx, dy]], startArrowhead: null, endArrowhead: "arrow"
    });
  }
  const doc = {
    type: "excalidraw", version: 2, source: "Ocira",
    elements, appState: { viewBackgroundColor: "#ffffff", gridSize: null }, files: {}
  };
  return new TextEncoder().encode(JSON.stringify(doc, null, 2) + "\n");
}

export function makeMermaid(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const d = resolveDiagram(title, sections, diagram);
  const lines = ["flowchart LR"];
  for (const n of d.nodes) lines.push(`  ${n.id.replace(/[^A-Za-z0-9_]/g, "_")}["${n.label.replaceAll('"', "'")}"]`);
  for (const e of d.edges ?? []) {
    const a = e.from.replace(/[^A-Za-z0-9_]/g, "_");
    const b = e.to.replace(/[^A-Za-z0-9_]/g, "_");
    lines.push(e.label ? `  ${a} -->|"${e.label.replaceAll('"', "'")}"| ${b}` : `  ${a} --> ${b}`);
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

export function makePlantUml(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    const body = rawContent.trim();
    return new TextEncoder().encode(body.includes("@startuml") ? body + "\n" : `@startuml\n${body}\n@enduml\n`);
  }
  const d = resolveDiagram(title, sections, diagram);
  const lines = ["@startuml", `title ${title}`];
  for (const n of d.nodes) lines.push(`rectangle "${n.label.replaceAll('"', "'")}" as ${n.id.replace(/[^A-Za-z0-9_]/g, "_")}`);
  for (const e of d.edges ?? []) {
    const a = e.from.replace(/[^A-Za-z0-9_]/g, "_");
    const b = e.to.replace(/[^A-Za-z0-9_]/g, "_");
    lines.push(e.label ? `${a} --> ${b} : ${e.label}` : `${a} --> ${b}`);
  }
  lines.push("@enduml");
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

export function makeGraphviz(title: string, sections: DocumentSection[], diagram?: DiagramInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const d = resolveDiagram(title, sections, diagram);
  const lines = [`digraph "${title.replaceAll('"', "'")}" {`, '  rankdir=LR;', '  node [shape=box, style=rounded];'];
  for (const n of d.nodes) lines.push(`  "${n.id}" [label="${n.label.replaceAll('"', "'")}"];`);
  for (const e of d.edges ?? []) {
    lines.push(e.label ? `  "${e.from}" -> "${e.to}" [label="${e.label.replaceAll('"', "'")}"];` : `  "${e.from}" -> "${e.to}";`);
  }
  lines.push("}");
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

function resolveMindMap(title: string, sections: DocumentSection[], mindmap?: MindMapNode): MindMapNode {
  if (mindmap?.text) return mindmap;
  return {
    text: title,
    children: sections.map((s, idx) => ({
      text: s.heading || `主题 ${idx + 1}`,
      children: [
        ...s.paragraphs.map(p => ({ text: p.slice(0, 120) })),
        ...(s.bullets ?? []).map(b => ({ text: b.slice(0, 120) }))
      ]
    }))
  };
}

/** Generate FreeMind (.mm) XML mindmap. */
export function makeFreeMind(title: string, sections: DocumentSection[], mindmap?: MindMapNode, rawContent?: string): Uint8Array {
  if (rawContent?.trim().startsWith("<map")) return new TextEncoder().encode(rawContent.trim() + "\n");
  const root = resolveMindMap(title, sections, mindmap);
  const render = (node: MindMapNode, indent: string): string => {
    const kids = node.children?.length
      ? "\n" + node.children.map(c => render(c, indent + "  ")).join("\n") + "\n" + indent
      : "";
    return `${indent}<node TEXT="${escapeXml(node.text)}">${kids}</node>`;
  };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<map version="1.0.1">\n${render(root, "  ")}\n</map>\n`;
  return new TextEncoder().encode(xml);
}

/** Generate XMind Zen (.xmind) ZIP archive openable directly in XMind. */
export function makeXMind(title: string, sections: DocumentSection[], mindmap?: MindMapNode): Uint8Array {
  const root = resolveMindMap(title, sections, mindmap);
  let seq = 1;
  const toTopic = (node: MindMapNode): Record<string, unknown> => ({
    id: `topic_${seq++}`,
    title: node.text,
    ...(node.children?.length ? { children: { attached: node.children.map(toTopic) } } : {})
  });
  const content = [{
    id: "sheet_1",
    class: "sheet",
    title,
    rootTopic: { ...toTopic(root), structureClass: "org.xmind.ui.map.unbalanced" }
  }];
  const manifest = { "file-entries": { "content.json": {}, "metadata.json": {} } };
  const metadata = { creator: { name: "Ocira", version: "1.0" } };

  const zip = new AdmZip();
  zip.addFile("content.json", Buffer.from(JSON.stringify(content, null, 2), "utf8"));
  zip.addFile("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
  zip.addFile("metadata.json", Buffer.from(JSON.stringify(metadata, null, 2), "utf8"));
  return new Uint8Array(zip.toBuffer());
}
