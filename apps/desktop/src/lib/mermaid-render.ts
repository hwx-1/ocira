/**
 * 零依赖、100% 离线、XSS 安全的 Mermaid → SVG 渲染引擎。
 *
 * 覆盖大模型在技术文档与架构设计中最常生成的 7 类图表：
 * 1. flowchart / graph（TD / TB / BT / LR / RL，含多形状节点、边标签、虚线/粗线与 subgraph）
 * 2. sequenceDiagram（participant / actor、同步/异步/自环箭头、Note、loop/alt/opt 分组）
 * 3. stateDiagram / stateDiagram-v2（[*] 起止点、状态节点与迁移标注）
 * 4. pie（标题、扇形/圆环与右侧百分比图例）
 * 5. gantt（分区任务时间轴）
 * 6. mindmap（缩进树形思维导图）
 * 7. classDiagram / erDiagram（实体/类属性卡片与关系连线）
 *
 * 所有用户输入文本统一经 XML 转义后输出纯矢量 `<svg>`，不依赖外部 CDN 或 DOM eval。
 */

export type MermaidTheme = "light" | "dark";

export type MermaidRenderResult =
  | { ok: true; svg: string; diagramType: string; width: number; height: number }
  | { ok: false; error: string };

interface Palette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  accent: string;
  text: string;
  muted: string;
  edge: string;
  noteBg: string;
  noteBorder: string;
  series: string[];
}

const PALETTES: Record<MermaidTheme, Palette> = {
  light: {
    bg: "#ffffff",
    surface: "#f8fafc",
    surfaceAlt: "#eef4ff",
    border: "#cbd5e1",
    accent: "#2563eb",
    text: "#0f172a",
    muted: "#475569",
    edge: "#64748b",
    noteBg: "#fef9c3",
    noteBorder: "#eab308",
    series: ["#2563eb", "#0891b2", "#16a34a", "#d97706", "#7c3aed", "#dc2626", "#0d9488", "#ea580c"]
  },
  dark: {
    bg: "#18181b",
    surface: "#232329",
    surfaceAlt: "#1e293b",
    border: "#3f3f46",
    accent: "#60a5fa",
    text: "#f4f4f5",
    muted: "#a1a1aa",
    edge: "#94a3b8",
    noteBg: "#3b3416",
    noteBorder: "#ca8a04",
    series: ["#60a5fa", "#22d3ee", "#4ade80", "#fbbf24", "#a78bfa", "#f87171", "#2dd4bf", "#fb923c"]
  }
};

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** 估算字符串像素宽度（兼容中英文混排，防止中文标签超出节点框） */
function measureText(text: string, fontSize = 13): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x2e80 ? 1.05 : /[A-ZMW@]/.test(ch) ? 0.68 : /[il1.,|:]/.test(ch) ? 0.34 : 0.56;
  }
  return Math.ceil(units * fontSize);
}

function splitLines(label: string, maxChars = 24): string[] {
  const cleaned = label.replace(/<br\s*\/?>/gi, "\n").replace(/\\n/g, "\n").trim();
  const out: string[] = [];
  for (const raw of cleaned.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.length <= maxChars) {
      out.push(line);
      continue;
    }
    let buf = "";
    for (const ch of line) {
      buf += ch;
      if (buf.length >= maxChars) {
        out.push(buf);
        buf = "";
      }
    }
    if (buf) out.push(buf);
  }
  return out.length ? out : [""];
}

function renderMultilineText(lines: string[], cx: number, cy: number, color: string, fontSize = 13, weight = "500"): string {
  const lineH = Math.round(fontSize * 1.38);
  const startY = cy - ((lines.length - 1) * lineH) / 2;
  return lines
    .map(
      (line, idx) =>
        `<text x="${cx}" y="${startY + idx * lineH}" text-anchor="middle" dominant-baseline="central" fill="${color}" font-size="${fontSize}" font-weight="${weight}" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif">${esc(line)}</text>`
    )
    .join("");
}

function wrapSvg(width: number, height: number, body: string, p: Palette, defs = ""): string {
  const w = Math.max(200, Math.ceil(width));
  const h = Math.max(120, Math.ceil(height));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img">
<defs>
  <marker id="oc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="${p.edge}" />
  </marker>
  <marker id="oc-arrow-accent" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="${p.accent}" />
  </marker>
  ${defs}
</defs>
<rect width="${w}" height="${h}" rx="12" fill="${p.bg}" />
${body}
</svg>`;
}

// ============================================================================
// 1. Flowchart / Graph
// ============================================================================

type FlowShape = "rect" | "rounded" | "stadium" | "diamond" | "circle" | "cylinder" | "subroutine";

interface FlowNode {
  id: string;
  label: string;
  shape: FlowShape;
  subgraph?: string;
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  style: "solid" | "dashed" | "thick";
  arrow: boolean;
}

function unquote(text: string): string {
  const t = text.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseNodeToken(raw: string): { id: string; label?: string; shape?: FlowShape } | null {
  const token = raw.trim().replace(/:::[\w-]+$/, "").trim();
  if (!token) return null;
  const patterns: Array<[RegExp, FlowShape]> = [
    [/^([\w.-]+)\s*\(\[([\s\S]+?)\]\)$/, "stadium"],
    [/^([\w.-]+)\s*\[\(([\s\S]+?)\)\]$/, "cylinder"],
    [/^([\w.-]+)\s*\[\[([\s\S]+?)\]\]$/, "subroutine"],
    [/^([\w.-]+)\s*\(\(([\s\S]+?)\)\)$/, "circle"],
    [/^([\w.-]+)\s*\{\{([\s\S]+?)\}\}$/, "diamond"],
    [/^([\w.-]+)\s*\{([\s\S]+?)\}$/, "diamond"],
    [/^([\w.-]+)\s*\(([\s\S]+?)\)$/, "rounded"],
    [/^([\w.-]+)\s*\[([\s\S]+?)\]$/, "rect"],
    [/^([\w.-]+)\s*>([\s\S]+?)\]$/, "rect"]
  ];
  for (const [re, shape] of patterns) {
    const m = token.match(re);
    if (m) return { id: m[1], label: unquote(m[2]), shape };
  }
  if (/^[\w.-]+$/.test(token)) return { id: token };
  return null;
}

function renderFlowchart(lines: string[], header: string, p: Palette): MermaidRenderResult {
  const dirMatch = header.match(/^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i);
  const dir = (dirMatch?.[1] ?? "TD").toUpperCase() as "TD" | "TB" | "BT" | "LR" | "RL";
  const horizontal = dir === "LR" || dir === "RL";
  const reversed = dir === "BT" || dir === "RL";

  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const subgraphs = new Map<string, { id: string; title: string; nodes: string[] }>();
  const subgraphStack: string[] = [];

  const ensureNode = (raw: string): string | null => {
    const parsed = parseNodeToken(raw);
    if (!parsed) return null;
    const currentSub = subgraphStack[subgraphStack.length - 1];
    const existing = nodes.get(parsed.id);
    if (!existing) {
      nodes.set(parsed.id, {
        id: parsed.id,
        label: parsed.label ?? parsed.id,
        shape: parsed.shape ?? "rect",
        subgraph: currentSub
      });
    } else {
      if (parsed.label) existing.label = parsed.label;
      if (parsed.shape) existing.shape = parsed.shape;
      if (currentSub && !existing.subgraph) existing.subgraph = currentSub;
    }
    if (currentSub) {
      const sg = subgraphs.get(currentSub);
      if (sg && !sg.nodes.includes(parsed.id)) sg.nodes.push(parsed.id);
    }
    return parsed.id;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, "").trim();
    if (!line || /^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;
    if (/^end$/i.test(line)) {
      subgraphStack.pop();
      continue;
    }
    const sgMatch = line.match(/^subgraph\s+([\w.-]+)(?:\s*\[([^\]]+)\])?$/i) ?? line.match(/^subgraph\s+"?([^"\n]+)"?$/i);
    if (sgMatch && /^subgraph\b/i.test(line)) {
      const id = sgMatch[1].replace(/\s+/g, "_");
      const title = unquote(sgMatch[2] ?? sgMatch[1]);
      subgraphs.set(id, { id, title, nodes: [] });
      subgraphStack.push(id);
      continue;
    }

    // 拆解分号分隔语句
    for (const stmt of line.split(";").map((s) => s.trim()).filter(Boolean)) {
      // 匹配链式边：A -->|label| B --> C 或 A -- label --> B
      const edgeRe = /(-->|==>|-\.->|---|===|-\.-|<-->|<==>|<-?\.->|--\s+([^-\n]+?)\s+-->|-\.\s+([^.\n]+?)\s+\.->|==\s+([^=\n]+?)\s+==>)(?:\s*\|([^|]+)\|)?/g;
      const parts: Array<{ token: string; edge?: { style: FlowEdge["style"]; arrow: boolean; label?: string } }> = [];
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      while ((match = edgeRe.exec(stmt)) !== null) {
        const before = stmt.slice(lastIdx, match.index).trim();
        const op = match[1];
        const label = unquote((match[5] ?? match[2] ?? match[3] ?? match[4] ?? "").trim()) || undefined;
        const style: FlowEdge["style"] = op.includes(".") ? "dashed" : op.includes("=") ? "thick" : "solid";
        const arrow = op.includes(">") || op.includes("<");
        parts.push({ token: before, edge: { style, arrow, label } });
        lastIdx = match.index + match[0].length;
      }
      if (parts.length > 0) {
        parts.push({ token: stmt.slice(lastIdx).trim() });
        for (let i = 0; i < parts.length - 1; i++) {
          const leftGroup = parts[i].token.split("&").map((t) => t.trim()).filter(Boolean);
          const rightGroup = parts[i + 1].token.split("&").map((t) => t.trim()).filter(Boolean);
          const meta = parts[i].edge!;
          for (const l of leftGroup) {
            const fromId = ensureNode(l);
            if (!fromId) continue;
            for (const r of rightGroup) {
              const toId = ensureNode(r);
              if (!toId) continue;
              edges.push({ from: fromId, to: toId, label: meta.label, style: meta.style, arrow: meta.arrow });
            }
          }
        }
      } else {
        ensureNode(stmt);
      }
    }
  }

  if (nodes.size === 0) return { ok: false, error: "未解析到流程图节点" };

  // 计算节点尺寸
  const nodeList = [...nodes.values()];
  const box = new Map<string, { w: number; h: number; lines: string[] }>();
  for (const node of nodeList) {
    const labelLines = splitLines(node.label, 22);
    const maxLineW = labelLines.reduce((m, l) => Math.max(m, measureText(l, 13)), 44);
    const padX = node.shape === "diamond" ? 42 : node.shape === "circle" ? 28 : 30;
    const padY = node.shape === "diamond" ? 30 : 20;
    let w = Math.max(96, maxLineW + padX);
    let h = Math.max(42, labelLines.length * 19 + padY);
    if (node.shape === "circle") {
      const d = Math.max(w, h, 56);
      w = d;
      h = d;
    } else if (node.shape === "diamond") {
      w = Math.max(w + 18, 112);
      h = Math.max(h + 18, 64);
    }
    box.set(node.id, { w, h, lines: labelLines });
  }

  // 分层拓扑布局：先通过 DFS 识别环回边（back-edges）剔除出 DAG，再按最长路径分层，避免环路膨胀空层
  const outAdj = new Map<string, string[]>();
  for (const n of nodeList) outAdj.set(n.id, []);
  for (const e of edges) {
    if (e.from !== e.to) outAdj.get(e.from)?.push(e.to);
  }

  const dfsState = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=on-stack, 2=done
  const dagOut = new Map<string, string[]>();
  const dagInDeg = new Map<string, number>();
  for (const n of nodeList) {
    dfsState.set(n.id, 0);
    dagOut.set(n.id, []);
    dagInDeg.set(n.id, 0);
  }
  const visitDfs = (u: string) => {
    dfsState.set(u, 1);
    for (const v of outAdj.get(u) ?? []) {
      const st = dfsState.get(v) ?? 0;
      if (st === 1) continue; // 环回边：保留连线绘制，但不参与分层排秩
      dagOut.get(u)!.push(v);
      dagInDeg.set(v, (dagInDeg.get(v) ?? 0) + 1);
      if (st === 0) visitDfs(v);
    }
    dfsState.set(u, 2);
  };
  for (const n of nodeList) {
    if (dfsState.get(n.id) === 0) visitDfs(n.id);
  }

  const rank = new Map<string, number>();
  const queue = nodeList.filter((n) => (dagInDeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  if (queue.length === 0) queue.push(nodeList[0].id);
  for (const id of queue) rank.set(id, 0);

  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    const r = rank.get(u) ?? 0;
    for (const v of dagOut.get(u) ?? []) {
      if ((rank.get(v) ?? -1) < r + 1) rank.set(v, r + 1);
      const nextIn = (dagInDeg.get(v) ?? 1) - 1;
      dagInDeg.set(v, nextIn);
      if (nextIn <= 0) queue.push(v);
    }
  }
  for (const n of nodeList) {
    if (!rank.has(n.id)) rank.set(n.id, 0);
  }

  // 压缩空层，保证层级从 0 连续递增
  const distinctRanks = [...new Set(rank.values())].sort((a, b) => a - b);
  const rankIndex = new Map(distinctRanks.map((r, idx) => [r, idx]));
  for (const [id, r] of rank) rank.set(id, rankIndex.get(r) ?? 0);

  const maxRank = Math.max(0, distinctRanks.length - 1);
  if (reversed) {
    for (const [id, r] of rank) rank.set(id, maxRank - r);
  }

  const layers: FlowNode[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const n of nodeList) layers[rank.get(n.id) ?? 0].push(n);

  const pad = 34;
  const rankGap = horizontal ? 72 : 56;
  const crossGap = horizontal ? 34 : 36;
  const pos = new Map<string, { x: number; y: number; w: number; h: number }>();

  const layerPrimary = layers.map((layer) =>
    layer.reduce((m, n) => Math.max(m, horizontal ? box.get(n.id)!.w : box.get(n.id)!.h), 48)
  );
  const layerCross = layers.map((layer) =>
    layer.reduce((sum, n, idx) => sum + (horizontal ? box.get(n.id)!.h : box.get(n.id)!.w) + (idx > 0 ? crossGap : 0), 0)
  );
  const maxCross = Math.max(...layerCross, 160);

  let primaryCursor = pad;
  layers.forEach((layer, li) => {
    const primarySize = layerPrimary[li];
    let crossCursor = pad + (maxCross - layerCross[li]) / 2;
    for (const node of layer) {
      const b = box.get(node.id)!;
      if (horizontal) {
        const x = primaryCursor + (primarySize - b.w) / 2;
        const y = crossCursor;
        pos.set(node.id, { x, y, w: b.w, h: b.h });
        crossCursor += b.h + crossGap;
      } else {
        const x = crossCursor;
        const y = primaryCursor + (primarySize - b.h) / 2;
        pos.set(node.id, { x, y, w: b.w, h: b.h });
        crossCursor += b.w + crossGap;
      }
    }
    primaryCursor += primarySize + rankGap;
  });

  const totalW = (horizontal ? primaryCursor - rankGap + pad : maxCross + pad * 2);
  const totalH = (horizontal ? maxCross + pad * 2 : primaryCursor - rankGap + pad);

  const parts: string[] = [];

  // 1) Subgraphs
  for (const sg of subgraphs.values()) {
    const boxes = sg.nodes.map((id) => pos.get(id)).filter((v): v is NonNullable<typeof v> => Boolean(v));
    if (boxes.length === 0) continue;
    const minX = Math.min(...boxes.map((b) => b.x)) - 16;
    const minY = Math.min(...boxes.map((b) => b.y)) - 30;
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 16;
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 14;
    parts.push(
      `<rect x="${minX}" y="${minY}" width="${maxX - minX}" height="${maxY - minY}" rx="10" fill="${p.surfaceAlt}" fill-opacity="0.48" stroke="${p.border}" stroke-dasharray="5 4" stroke-width="1.2" />`,
      `<text x="${minX + 10}" y="${minY + 18}" fill="${p.muted}" font-size="11.5" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(sg.title)}</text>`
    );
  }

  // 2) Edges
  for (const edge of edges) {
    const a = pos.get(edge.from);
    const b = pos.get(edge.to);
    if (!a || !b) continue;
    const ax = a.x + a.w / 2;
    const ay = a.y + a.h / 2;
    const bx = b.x + b.w / 2;
    const by = b.y + b.h / 2;

    let d = "";
    let lx = (ax + bx) / 2;
    let ly = (ay + by) / 2;

    if (edge.from === edge.to) {
      const sx = a.x + a.w;
      const sy = ay - 6;
      const ex = a.x + a.w;
      const ey = ay + 6;
      d = `M ${sx} ${sy} C ${sx + 34} ${sy - 18}, ${ex + 34} ${ey + 18}, ${ex} ${ey}`;
      lx = sx + 32;
      ly = ay;
    } else if (horizontal) {
      const forward = bx >= ax;
      const sx = forward ? a.x + a.w : a.x;
      const sy = ay;
      const ex = forward ? b.x : b.x + b.w;
      const ey = by;
      if (!forward && Math.abs(sy - ey) < 24) {
        const arcY = Math.min(a.y, b.y) - 26;
        d = `M ${sx} ${sy} Q ${(sx + ex) / 2} ${arcY} ${ex} ${ey}`;
        ly = arcY + 4;
      } else {
        const mx = (sx + ex) / 2;
        d = `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${ex} ${ey}`;
      }
      lx = (sx + ex) / 2;
      ly = (sy + ey) / 2;
    } else {
      const forward = by >= ay;
      const sx = ax;
      const sy = forward ? a.y + a.h : a.y;
      const ex = bx;
      const ey = forward ? b.y : b.y + b.h;
      if (!forward && Math.abs(sx - ex) < 30) {
        const arcX = Math.max(a.x + a.w, b.x + b.w) + 32;
        d = `M ${sx} ${sy} Q ${arcX} ${(sy + ey) / 2} ${ex} ${ey}`;
        lx = arcX - 4;
      } else {
        const my = (sy + ey) / 2;
        d = `M ${sx} ${sy} C ${sx} ${my}, ${ex} ${my}, ${ex} ${ey}`;
      }
    }

    const strokeW = edge.style === "thick" ? 2.4 : 1.5;
    const dash = edge.style === "dashed" ? ' stroke-dasharray="5 4"' : "";
    const marker = edge.arrow ? ' marker-end="url(#oc-arrow)"' : "";
    parts.push(`<path d="${d}" fill="none" stroke="${p.edge}" stroke-width="${strokeW}"${dash}${marker} />`);

    if (edge.label) {
      const lw = measureText(edge.label, 11.5) + 14;
      parts.push(
        `<rect x="${lx - lw / 2}" y="${ly - 10}" width="${lw}" height="20" rx="6" fill="${p.bg}" stroke="${p.border}" stroke-width="0.8" />`,
        `<text x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="central" fill="${p.muted}" font-size="11.5" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(edge.label)}</text>`
      );
    }
  }

  // 3) Nodes
  for (const node of nodeList) {
    const r = pos.get(node.id)!;
    const b = box.get(node.id)!;
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    if (node.shape === "diamond") {
      const pts = `${cx},${r.y} ${r.x + r.w},${cy} ${cx},${r.y + r.h} ${r.x},${cy}`;
      parts.push(`<polygon points="${pts}" fill="${p.surfaceAlt}" stroke="${p.accent}" stroke-width="1.5" />`);
    } else if (node.shape === "circle") {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r.w / 2}" fill="${p.surface}" stroke="${p.accent}" stroke-width="1.5" />`);
    } else if (node.shape === "cylinder") {
      const ry = 8;
      parts.push(
        `<path d="M ${r.x} ${r.y + ry} L ${r.x} ${r.y + r.h - ry} A ${r.w / 2} ${ry} 0 0 0 ${r.x + r.w} ${r.y + r.h - ry} L ${r.x + r.w} ${r.y + ry}" fill="${p.surface}" stroke="${p.border}" stroke-width="1.5" />`,
        `<ellipse cx="${cx}" cy="${r.y + ry}" rx="${r.w / 2}" ry="${ry}" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1.5" />`
      );
    } else {
      const rx = node.shape === "stadium" ? r.h / 2 : node.shape === "rounded" ? 10 : 6;
      parts.push(`<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${rx}" fill="${p.surface}" stroke="${p.border}" stroke-width="1.5" />`);
      if (node.shape === "subroutine") {
        parts.push(
          `<line x1="${r.x + 8}" y1="${r.y}" x2="${r.x + 8}" y2="${r.y + r.h}" stroke="${p.border}" stroke-width="1.2" />`,
          `<line x1="${r.x + r.w - 8}" y1="${r.y}" x2="${r.x + r.w - 8}" y2="${r.y + r.h}" stroke="${p.border}" stroke-width="1.2" />`
        );
      }
    }
    parts.push(renderMultilineText(b.lines, cx, cy, p.text, 13));
  }

  return { ok: true, svg: wrapSvg(totalW, totalH, parts.join("\n"), p), diagramType: "flowchart", width: totalW, height: totalH };
}

// ============================================================================
// 2. Sequence Diagram
// ============================================================================

function renderSequence(lines: string[], p: Palette): MermaidRenderResult {
  const participants: Array<{ id: string; label: string }> = [];
  const pMap = new Map<string, number>();
  const ensureP = (id: string, label?: string) => {
    const clean = id.trim();
    const existing = pMap.get(clean);
    if (existing !== undefined) {
      if (label) participants[existing].label = label;
      return existing;
    }
    const idx = participants.length;
    participants.push({ id: clean, label: label || clean });
    pMap.set(clean, idx);
    return idx;
  };

  type SeqItem =
    | { kind: "msg"; from: number; to: number; text: string; dashed: boolean }
    | { kind: "note"; targets: number[]; text: string }
    | { kind: "block-start"; label: string }
    | { kind: "block-else"; label: string }
    | { kind: "block-end" };

  const items: SeqItem[] = [];
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, "").trim();
    if (!line || /^(?:autonumber|activate|deactivate)\b/i.test(line)) continue;

    const pDecl = line.match(/^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i);
    if (pDecl) {
      ensureP(pDecl[1], pDecl[2]?.trim());
      continue;
    }
    const noteMatch = line.match(/^Note\s+(?:right of|left of|over)\s+([^:]+):\s*(.+)$/i);
    if (noteMatch) {
      const targets = noteMatch[1].split(",").map((s) => ensureP(s.trim()));
      items.push({ kind: "note", targets, text: noteMatch[2].trim() });
      continue;
    }
    const blockStart = line.match(/^(loop|alt|opt|par|rect)\s*(.*)$/i);
    if (blockStart) {
      items.push({ kind: "block-start", label: `${blockStart[1].toUpperCase()} ${blockStart[2].trim()}`.trim() });
      continue;
    }
    const blockElse = line.match(/^(else|and)\s*(.*)$/i);
    if (blockElse) {
      items.push({ kind: "block-else", label: blockElse[2].trim() });
      continue;
    }
    if (/^end$/i.test(line)) {
      items.push({ kind: "block-end" });
      continue;
    }
    const msgMatch = line.match(/^([^-\s][^->]*?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*[+-]?([^:]+?):\s*(.*)$/);
    if (msgMatch) {
      const from = ensureP(msgMatch[1]);
      const to = ensureP(msgMatch[3]);
      items.push({ kind: "msg", from, to, text: msgMatch[4].trim(), dashed: msgMatch[2].startsWith("--") });
    }
  }

  if (participants.length === 0) return { ok: false, error: "未解析到时序图参与者" };

  const colGap = 158;
  const padX = 48;
  const headerY = 24;
  const boxH = 38;
  const colX = participants.map((_, i) => padX + 54 + i * colGap);
  const totalW = Math.max(320, padX * 2 + 108 + (participants.length - 1) * colGap);

  let y = headerY + boxH + 28;
  const bodyParts: string[] = [];
  const blockStack: Array<{ startY: number; label: string }> = [];

  for (const item of items) {
    if (item.kind === "block-start") {
      blockStack.push({ startY: y - 10, label: item.label });
      y += 22;
    } else if (item.kind === "block-else") {
      bodyParts.push(
        `<line x1="${padX - 10}" y1="${y}" x2="${totalW - padX + 10}" y2="${y}" stroke="${p.border}" stroke-dasharray="4 4" />`,
        item.label
          ? `<text x="${padX}" y="${y + 14}" fill="${p.muted}" font-size="11" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">[${esc(item.label)}]</text>`
          : ""
      );
      y += 24;
    } else if (item.kind === "block-end") {
      const open = blockStack.pop();
      if (open) {
        const bx = padX - 12;
        const bw = totalW - bx * 2;
        const bh = Math.max(36, y - open.startY + 6);
        const lw = measureText(open.label, 11) + 16;
        bodyParts.unshift(
          `<rect x="${bx}" y="${open.startY}" width="${bw}" height="${bh}" rx="6" fill="none" stroke="${p.border}" stroke-width="1.2" />`,
          `<rect x="${bx}" y="${open.startY}" width="${lw}" height="20" rx="4" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1" />`,
          `<text x="${bx + 8}" y="${open.startY + 10}" dominant-baseline="central" fill="${p.accent}" font-size="10.5" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(open.label)}</text>`
        );
      }
      y += 14;
    } else if (item.kind === "note") {
      const xs = item.targets.map((idx) => colX[idx]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const linesTxt = splitLines(item.text, 26);
      const nw = Math.max(120, Math.max(...linesTxt.map((l) => measureText(l, 11.5))) + 24);
      const nh = linesTxt.length * 16 + 14;
      bodyParts.push(
        `<rect x="${cx - nw / 2}" y="${y - 4}" width="${nw}" height="${nh}" rx="6" fill="${p.noteBg}" stroke="${p.noteBorder}" stroke-width="1" />`,
        renderMultilineText(linesTxt, cx, y - 4 + nh / 2, p.text, 11.5, "400")
      );
      y += nh + 18;
    } else {
      const x1 = colX[item.from];
      const x2 = colX[item.to];
      const dash = item.dashed ? ' stroke-dasharray="5 4"' : "";
      if (item.from === item.to) {
        bodyParts.push(
          `<path d="M ${x1} ${y} L ${x1 + 42} ${y} L ${x1 + 42} ${y + 22} L ${x1} ${y + 22}" fill="none" stroke="${p.edge}" stroke-width="1.5"${dash} marker-end="url(#oc-arrow)" />`,
          `<text x="${x1 + 48}" y="${y + 11}" dominant-baseline="central" fill="${p.text}" font-size="12" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(item.text)}</text>`
        );
        y += 42;
      } else {
        const mx = (x1 + x2) / 2;
        bodyParts.push(
          `<line x1="${x1}" y1="${y + 12}" x2="${x2}" y2="${y + 12}" stroke="${p.edge}" stroke-width="1.5"${dash} marker-end="url(#oc-arrow)" />`,
          `<text x="${mx}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${p.text}" font-size="12" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(item.text)}</text>`
        );
        y += 38;
      }
    }
  }

  const footerY = y + 10;
  const totalH = footerY + boxH + 22;
  const lifelines: string[] = [];
  participants.forEach((part, idx) => {
    const cx = colX[idx];
    const bw = Math.max(96, Math.min(144, measureText(part.label, 12.5) + 26));
    lifelines.push(
      `<line x1="${cx}" y1="${headerY + boxH}" x2="${cx}" y2="${footerY}" stroke="${p.border}" stroke-dasharray="4 4" stroke-width="1.2" />`,
      `<rect x="${cx - bw / 2}" y="${headerY}" width="${bw}" height="${boxH}" rx="8" fill="${p.surface}" stroke="${p.border}" stroke-width="1.4" />`,
      renderMultilineText([part.label], cx, headerY + boxH / 2, p.text, 12.5, "600"),
      `<rect x="${cx - bw / 2}" y="${footerY}" width="${bw}" height="${boxH}" rx="8" fill="${p.surface}" stroke="${p.border}" stroke-width="1.4" />`,
      renderMultilineText([part.label], cx, footerY + boxH / 2, p.text, 12.5, "600")
    );
  });

  return {
    ok: true,
    svg: wrapSvg(totalW, totalH, [...lifelines, ...bodyParts].join("\n"), p),
    diagramType: "sequenceDiagram",
    width: totalW,
    height: totalH
  };
}

// ============================================================================
// 3. Pie Chart
// ============================================================================

function renderPie(lines: string[], header: string, p: Palette): MermaidRenderResult {
  let title = header.replace(/^pie\b(?:\s+showData)?/i, "").replace(/^title\s+/i, "").trim();
  const slices: Array<{ label: string; value: number }> = [];
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, "").trim();
    if (!line) continue;
    const tMatch = line.match(/^title\s+(.+)$/i);
    if (tMatch) {
      title = tMatch[1].trim();
      continue;
    }
    const sMatch = line.match(/^"([^"]+)"\s*:\s*([\d.]+)/);
    if (sMatch) {
      const value = Number.parseFloat(sMatch[2]);
      if (Number.isFinite(value) && value > 0) slices.push({ label: sMatch[1], value });
    }
  }
  if (slices.length === 0) return { ok: false, error: "未解析到饼图数据项" };

  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const r = 86;
  const cx = 132;
  const topOffset = title ? 46 : 24;
  const cy = topOffset + r + 10;
  const legendX = cx + r + 42;
  const legendWidth = Math.max(150, ...slices.map((s) => measureText(`${s.label} (100%)`, 12.5) + 34));
  const totalW = legendX + legendWidth + 24;
  const totalH = Math.max(cy + r + 28, topOffset + slices.length * 26 + 34);

  const parts: string[] = [];
  if (title) {
    parts.push(`<text x="${totalW / 2}" y="26" text-anchor="middle" fill="${p.text}" font-size="14.5" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(title)}</text>`);
  }

  let angle = -Math.PI / 2;
  slices.forEach((slice, idx) => {
    const frac = slice.value / total;
    const color = p.series[idx % p.series.length];
    const nextAngle = angle + frac * Math.PI * 2;
    if (slices.length === 1) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" />`);
    } else {
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(nextAngle);
      const y2 = cy + r * Math.sin(nextAngle);
      const largeArc = frac > 0.5 ? 1 : 0;
      parts.push(`<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="${p.bg}" stroke-width="2" />`);
    }
    const ly = topOffset + 18 + idx * 26;
    const pct = `${Math.round(frac * 1000) / 10}%`;
    parts.push(
      `<rect x="${legendX}" y="${ly - 6}" width="12" height="12" rx="3" fill="${color}" />`,
      `<text x="${legendX + 20}" y="${ly}" dominant-baseline="central" fill="${p.text}" font-size="12.5" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(slice.label)} <tspan fill="${p.muted}">(${pct})</tspan></text>`
    );
    angle = nextAngle;
  });
  // 现代环形内孔
  parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.round(r * 0.42)}" fill="${p.bg}" />`);

  return { ok: true, svg: wrapSvg(totalW, totalH, parts.join("\n"), p), diagramType: "pie", width: totalW, height: totalH };
}

// ============================================================================
// 4. State Diagram (rewritten cleanly into flowchart nodes & transitions)
// ============================================================================

function renderStateDiagram(lines: string[], p: Palette): MermaidRenderResult {
  const flowLines: string[] = [];
  let startCount = 0;
  let endCount = 0;
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, "").trim();
    if (!line || /^(?:direction|note|state\s+\S+\s*\{|\})$/i.test(line)) continue;
    const alias = line.match(/^state\s+"([^"]+)"\s+as\s+([\w.-]+)$/i);
    if (alias) {
      flowLines.push(`${alias[2]}(${alias[1]})`);
      continue;
    }
    const trans = line.match(/^(\[\*\]|[\w.-]+)\s*-->\s*(\[\*\]|[\w.-]+)(?:\s*:\s*(.+))?$/);
    if (trans) {
      const from = trans[1] === "[*]" ? `__start_${++startCount}((开始))` : `${trans[1]}(${trans[1]})`;
      const to = trans[2] === "[*]" ? `__end_${++endCount}((结束))` : `${trans[2]}(${trans[2]})`;
      const lbl = trans[3]?.trim() ? `|${trans[3].trim()}|` : "";
      flowLines.push(`${from} -->${lbl} ${to}`);
    }
  }
  const rendered = renderFlowchart(flowLines, "flowchart TD", p);
  return rendered.ok ? { ...rendered, diagramType: "stateDiagram" } : rendered;
}

// ============================================================================
// 5. Gantt Timeline
// ============================================================================

function renderGantt(lines: string[], p: Palette): MermaidRenderResult {
  let title = "";
  let section = "任务";
  const tasks: Array<{ section: string; name: string; span: number; status: "done" | "active" | "crit" | "normal" }> = [];

  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, "").trim();
    if (!line || /^(?:dateFormat|axisFormat|excludes|includes|todayMarker|tickInterval)\b/i.test(line)) continue;
    const tMatch = line.match(/^title\s+(.+)$/i);
    if (tMatch) {
      title = tMatch[1].trim();
      continue;
    }
    const sMatch = line.match(/^section\s+(.+)$/i);
    if (sMatch) {
      section = sMatch[1].trim();
      continue;
    }
    const taskMatch = line.match(/^([^:]+):\s*(.+)$/);
    if (taskMatch) {
      const name = taskMatch[1].trim();
      const spec = taskMatch[2];
      const status = /\bcrit\b/i.test(spec) ? "crit" : /\bactive\b/i.test(spec) ? "active" : /\bdone\b/i.test(spec) ? "done" : "normal";
      const durMatch = spec.match(/(\d+)\s*([dwmh])/i);
      const span = durMatch ? Math.max(1, Math.min(12, Number.parseInt(durMatch[1], 10) * (durMatch[2].toLowerCase() === "w" ? 5 : 1))) : 3;
      tasks.push({ section, name, span, status });
    }
  }

  if (tasks.length === 0) return { ok: false, error: "未解析到甘特图任务" };

  const labelW = Math.min(200, Math.max(120, ...tasks.map((t) => measureText(t.name, 12) + 28)));
  const chartW = 360;
  const totalW = labelW + chartW + 36;
  const rowH = 30;
  const topY = title ? 48 : 24;
  const totalH = topY + tasks.length * rowH + 26;
  const totalSpan = tasks.reduce((s, t) => s + t.span, 0);

  const parts: string[] = [];
  if (title) {
    parts.push(`<text x="${totalW / 2}" y="26" text-anchor="middle" fill="${p.text}" font-size="14.5" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(title)}</text>`);
  }

  let cursor = 0;
  const sectionColors = new Map<string, string>();
  tasks.forEach((task, idx) => {
    if (!sectionColors.has(task.section)) {
      sectionColors.set(task.section, p.series[sectionColors.size % p.series.length]);
    }
    const y = topY + idx * rowH;
    const x = labelW + (cursor / totalSpan) * chartW;
    const w = Math.max(22, (task.span / totalSpan) * chartW);
    cursor += task.span;
    const fill = task.status === "crit" ? "#dc2626" : task.status === "done" ? p.border : sectionColors.get(task.section)!;
    parts.push(
      `<line x1="16" y1="${y + rowH - 2}" x2="${totalW - 16}" y2="${y + rowH - 2}" stroke="${p.border}" stroke-opacity="0.4" />`,
      `<text x="${labelW - 12}" y="${y + rowH / 2}" text-anchor="end" dominant-baseline="central" fill="${p.text}" font-size="12" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(task.name)}</text>`,
      `<rect x="${x.toFixed(1)}" y="${y + 5}" width="${w.toFixed(1)}" height="${rowH - 12}" rx="5" fill="${fill}" fill-opacity="${task.status === "done" ? 0.65 : 0.88}" />`
    );
  });

  return { ok: true, svg: wrapSvg(totalW, totalH, parts.join("\n"), p), diagramType: "gantt", width: totalW, height: totalH };
}

// ============================================================================
// 6. Mindmap
// ============================================================================

interface MindNode {
  label: string;
  depth: number;
  children: MindNode[];
  y?: number;
  x?: number;
  w?: number;
}

function renderMindmap(lines: string[], p: Palette): MermaidRenderResult {
  const entries = lines
    .map((raw) => {
      const cleaned = raw.replace(/%%.*$/, "");
      if (!cleaned.trim()) return null;
      const indent = cleaned.match(/^(\s*)/)?.[1].length ?? 0;
      const label = cleaned.trim().replace(/^(?:root)?(?:\(\(|\(\[|\(|\[|\{\{)/, "").replace(/(?:\)\)|\]\)|\)|\]|\}\})$/, "").trim();
      return label ? { indent, label } : null;
    })
    .filter((v): v is { indent: number; label: string } => Boolean(v));

  if (entries.length === 0) return { ok: false, error: "未解析到思维导图节点" };

  const root: MindNode = { label: entries[0].label, depth: 0, children: [] };
  const stack: Array<{ indent: number; node: MindNode }> = [{ indent: entries[0].indent, node: root }];

  for (let i = 1; i < entries.length; i++) {
    const item = entries[i];
    while (stack.length > 1 && stack[stack.length - 1].indent >= item.indent) stack.pop();
    const parent = stack[stack.length - 1].node;
    const node: MindNode = { label: item.label, depth: parent.depth + 1, children: [] };
    parent.children.push(node);
    stack.push({ indent: item.indent, node });
  }

  const colW = 165;
  const rowH = 38;
  let leafY = 34;
  let maxX = 240;

  const layout = (node: MindNode) => {
    node.w = Math.min(142, Math.max(78, measureText(node.label, 12.5) + 24));
    node.x = 28 + node.depth * colW;
    maxX = Math.max(maxX, node.x + node.w + 30);
    if (node.children.length === 0) {
      node.y = leafY;
      leafY += rowH;
    } else {
      for (const child of node.children) layout(child);
      node.y = ((node.children[0].y ?? 0) + (node.children[node.children.length - 1].y ?? 0)) / 2;
    }
  };
  layout(root);

  const parts: string[] = [];
  const draw = (node: MindNode, branchColor: string) => {
    const x = node.x!;
    const y = node.y!;
    const w = node.w!;
    const h = 30;
    node.children.forEach((child, idx) => {
      const color = node.depth === 0 ? p.series[idx % p.series.length] : branchColor;
      const sx = x + w;
      const sy = y;
      const ex = child.x!;
      const ey = child.y!;
      const mx = (sx + ex) / 2;
      parts.push(`<path d="M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${ex} ${ey}" fill="none" stroke="${color}" stroke-width="1.6" stroke-opacity="0.85" />`);
      draw(child, color);
    });
    const stroke = node.depth === 0 ? p.accent : branchColor;
    const fill = node.depth === 0 ? p.surfaceAlt : p.surface;
    parts.push(
      `<rect x="${x}" y="${y - h / 2}" width="${w}" height="${h}" rx="${node.depth === 0 ? 15 : 8}" fill="${fill}" stroke="${stroke}" stroke-width="${node.depth === 0 ? 1.8 : 1.3}" />`,
      renderMultilineText([node.label], x + w / 2, y, p.text, 12.5, node.depth === 0 ? "600" : "500")
    );
  };
  draw(root, p.accent);

  const totalH = Math.max(140, leafY + 12);
  return { ok: true, svg: wrapSvg(maxX, totalH, parts.join("\n"), p), diagramType: "mindmap", width: maxX, height: totalH };
}

// ============================================================================
// 7. Class / ER Diagram
// ============================================================================

function renderEntityDiagram(lines: string[], kind: "classDiagram" | "erDiagram", p: Palette): MermaidRenderResult {
  const entities = new Map<string, { name: string; fields: string[] }>();
  const relations: Array<{ from: string; to: string; label?: string }> = [];
  const ensure = (name: string) => {
    const clean = name.trim();
    if (!entities.has(clean)) entities.set(clean, { name: clean, fields: [] });
    return entities.get(clean)!;
  };

  let currentEntity: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, "").trim();
    if (!line) continue;
    if (line === "}") {
      currentEntity = null;
      continue;
    }
    if (currentEntity) {
      ensure(currentEntity).fields.push(line);
      continue;
    }
    const blockStart = line.match(/^(?:class\s+)?([\w-]+)\s*\{$/);
    if (blockStart) {
      currentEntity = blockStart[1];
      ensure(currentEntity);
      continue;
    }
    const erRel = line.match(/^([\w-]+)\s+[|o}{]+--[|o}{]+\s+([\w-]+)(?:\s*:\s*(.+))?$/);
    if (erRel) {
      ensure(erRel[1]);
      ensure(erRel[2]);
      relations.push({ from: erRel[1], to: erRel[2], label: erRel[3]?.replace(/^"|"$/g, "").trim() });
      continue;
    }
    const clsRel = line.match(/^([\w-]+)\s+(?:<\|--|--\|>|\*--|o--|-->|<--|\.\.>|\.\.\|>)\s+([\w-]+)(?:\s*:\s*(.+))?$/);
    if (clsRel) {
      ensure(clsRel[1]);
      ensure(clsRel[2]);
      relations.push({ from: clsRel[1], to: clsRel[2], label: clsRel[3]?.trim() });
      continue;
    }
    const member = line.match(/^([\w-]+)\s*:\s*(.+)$/);
    if (member) {
      ensure(member[1]).fields.push(member[2].trim());
    }
  }

  const list = [...entities.values()];
  if (list.length === 0) return { ok: false, error: "未解析到实体或类定义" };

  const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(list.length))));
  const gapX = 56;
  const gapY = 48;
  const pad = 28;
  const rects = new Map<string, { x: number; y: number; w: number; h: number }>();

  const cardSize = list.map((ent) => {
    const maxW = Math.max(measureText(ent.name, 13), ...ent.fields.map((f) => measureText(f, 11.5)));
    return { w: Math.max(136, Math.min(240, maxW + 28)), h: 34 + Math.max(1, ent.fields.length) * 20 + 10 };
  });

  const rowHeights: number[] = [];
  const colWidths: number[] = Array(cols).fill(140);
  list.forEach((_, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    colWidths[c] = Math.max(colWidths[c], cardSize[idx].w);
    rowHeights[r] = Math.max(rowHeights[r] ?? 0, cardSize[idx].h);
  });

  list.forEach((ent, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const x = pad + colWidths.slice(0, c).reduce((s, w) => s + w + gapX, 0);
    const y = pad + rowHeights.slice(0, r).reduce((s, h) => s + h + gapY, 0);
    rects.set(ent.name, { x, y, w: cardSize[idx].w, h: cardSize[idx].h });
  });

  const totalW = pad * 2 + colWidths.reduce((s, w) => s + w, 0) + Math.max(0, cols - 1) * gapX;
  const totalH = pad * 2 + rowHeights.reduce((s, h) => s + h, 0) + Math.max(0, rowHeights.length - 1) * gapY;

  const parts: string[] = [];
  for (const rel of relations) {
    const a = rects.get(rel.from);
    const b = rects.get(rel.to);
    if (!a || !b) continue;
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w / 2;
    const y2 = b.y + b.h / 2;
    parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${p.edge}" stroke-width="1.5" marker-end="url(#oc-arrow)" />`);
    if (rel.label) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const lw = measureText(rel.label, 11) + 12;
      parts.push(
        `<rect x="${mx - lw / 2}" y="${my - 9}" width="${lw}" height="18" rx="5" fill="${p.bg}" stroke="${p.border}" stroke-width="0.8" />`,
        `<text x="${mx}" y="${my}" text-anchor="middle" dominant-baseline="central" fill="${p.muted}" font-size="11" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(rel.label)}</text>`
      );
    }
  }

  for (const ent of list) {
    const r = rects.get(ent.name)!;
    parts.push(
      `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="8" fill="${p.surface}" stroke="${p.border}" stroke-width="1.4" />`,
      `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="32" rx="8" fill="${p.surfaceAlt}" />`,
      `<line x1="${r.x}" y1="${r.y + 32}" x2="${r.x + r.w}" y2="${r.y + 32}" stroke="${p.border}" stroke-width="1" />`,
      `<text x="${r.x + r.w / 2}" y="${r.y + 16}" text-anchor="middle" dominant-baseline="central" fill="${p.text}" font-size="12.5" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${esc(ent.name)}</text>`
    );
    ent.fields.forEach((field, idx) => {
      parts.push(
        `<text x="${r.x + 12}" y="${r.y + 48 + idx * 20}" dominant-baseline="central" fill="${p.muted}" font-size="11.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(field)}</text>`
      );
    });
  }

  return { ok: true, svg: wrapSvg(totalW, totalH, parts.join("\n"), p), diagramType: kind, width: totalW, height: totalH };
}

// ============================================================================
// Entry Point
// ============================================================================

export function renderMermaidSvg(source: string, theme: MermaidTheme = "light"): MermaidRenderResult {
  const cleaned = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rawLines = cleaned.split("\n");
  const nonEmptyIdx = rawLines.findIndex((line) => {
    const t = line.trim();
    return t.length > 0 && !t.startsWith("%%");
  });
  if (nonEmptyIdx < 0) return { ok: false, error: "Mermaid 图表内容为空" };

  const header = rawLines[nonEmptyIdx].trim();
  const bodyLines = rawLines.slice(nonEmptyIdx + 1);
  const p = PALETTES[theme];

  if (/^(?:flowchart|graph)\b/i.test(header)) return renderFlowchart(bodyLines, header, p);
  if (/^sequenceDiagram\b/i.test(header)) return renderSequence(bodyLines, p);
  if (/^pie\b/i.test(header)) return renderPie(bodyLines, header, p);
  if (/^stateDiagram(?:-v2)?\b/i.test(header)) return renderStateDiagram(bodyLines, p);
  if (/^gantt\b/i.test(header)) return renderGantt(bodyLines, p);
  if (/^mindmap\b/i.test(header)) return renderMindmap(bodyLines, p);
  if (/^classDiagram\b/i.test(header)) return renderEntityDiagram(bodyLines, "classDiagram", p);
  if (/^erDiagram\b/i.test(header)) return renderEntityDiagram(bodyLines, "erDiagram", p);

  return { ok: false, error: `暂不支持离线渲染该 Mermaid 图表类型（${header.split(/\s+/)[0]}），已显示源码。` };
}
