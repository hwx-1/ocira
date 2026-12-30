import type { VisualEdge, VisualNodeItem, VisualStage } from "./agent-visual-model";

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 140;
const INSET = 48;
const standard = { nodeWidth: NODE_WIDTH, nodeHeight: NODE_HEIGHT, gapX: 56, gapY: 38, heading: 56, foot: 26, pad: 24 };
const overlay = { nodeWidth: 232, nodeHeight: 84, gapX: 90, gapY: 10, heading: 31, foot: 12, pad: 12 };

interface Slot {
  node: VisualNodeItem;
  x: number;
  y: number;
}
interface BranchGroup {
  left: number;
  top: number;
  width: number;
  height: number;
  count: number;
}
interface Wire {
  edge: VisualEdge;
  d: string;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  arrow?: { x: number; y: number };
}

function connector(edge: VisualEdge, from: Slot, to: Slot, track: number, metrics: typeof standard): Wire {
  const { nodeWidth, nodeHeight, gapX } = metrics;
  const x = from.x + nodeWidth, y = from.y + nodeHeight / 2;
  const u = to.x, v = to.y + nodeHeight / 2;
  const wire = { edge, startX: x, startY: y, endX: u, endY: v };
  if (u - x <= gapX) {
    // A split or join shares one rail. Independent paths between two parallel
    // columns retain their own curves so they don't imply a shared dependency.
    if (metrics === overlay && (from.node.dependents.length > 1 || to.node.dependsOn.length > 1 || y === v)) {
      return { ...wire, d: `M${x} ${y} H${(x + u) / 2} V${v} H${u}` };
    }
    const bend = (u - x) * .52;
    return { ...wire, d: `M${x} ${y} C${x + bend} ${y} ${u - bend} ${v} ${u} ${v}`,
      arrow: y === v ? { x: (x + u) / 2, y } : undefined };
  }
  // A dependency that skips columns travels above the branch labels.
  return { ...wire,
    d: `M${x} ${y} q16 0 16 -16 V${track + 12} q0 -12 12 -12 H${u - 28} q12 0 12 12 V${v - 16} q0 16 16 16`,
    arrow: { x: (x + u) / 2, y: track } };
}

/** One round per viewport. Resolve all positions from the graph so that
 * a streaming label can never move a port or cause DOM measurement loops. */
export function workflowLayout(stages: VisualStage[], edges: VisualEdge[], floating = false) {
  const metrics = floating ? overlay : standard;
  const { nodeWidth, nodeHeight, gapX, gapY, heading, foot, pad } = metrics;
  const pitch = nodeWidth + gapX;
  const stride = nodeHeight + gapY;
  const slots = new Map<string, Slot>();
  const groups: BranchGroup[] = [];
  const paths: Wire[] = [];
  const rows = Math.max(1, ...stages.map(column => column.nodes.length));
  const width = stages.length * pitch - gapX + 2 * INSET;
  const top = edges.some(edge => edge.toStage - edge.fromStage > 1) ? heading + 30 : heading;
  const height = rows * stride - gapY + top + foot;
  let group: BranchGroup | undefined;
  for (const [index, column] of stages.entries()) {
    const x = INSET + index * pitch;
    const y = top + (rows - column.nodes.length) * stride / 2;
    const count = column.nodes.length;
    if (count === 1) group = undefined;
    else if (!group) {
      group = { left: x - pad, top: y - heading, count, width: nodeWidth + pad * 2, height: count * stride - gapY + heading + foot };
      groups.push(group);
    } else {
      group.width += pitch;
      if (group.count < count) {
        group.top = y - heading;
        group.count = count;
        group.height = count * stride - gapY + heading + foot;
      }
    }
    column.nodes.forEach((node, i) => slots.set(node.nodeId, { node, x, y: y + i * stride }));
  }
  let track = 0;
  for (const edge of edges) {
    const from = slots.get(edge.from), to = slots.get(edge.to);
    if (!from || !to || from.x >= to.x || from.node.round !== to.node.round) continue;
    paths.push(connector(edge, from, to, 4 + (track % 4) * 6, metrics));
    if (to.x - from.x > pitch) track++;
  }
  return { slots, paths, groups, width, height, nodeWidth, nodeHeight };
}
