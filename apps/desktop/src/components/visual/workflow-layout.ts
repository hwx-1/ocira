import type { VisualEdge, VisualNodeItem, VisualStage } from "./agent-visual-model";

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 140;
const GAP_X = 56;
const GAP_Y = 38;
const INSET = 48;
const PITCH = NODE_WIDTH + GAP_X;
const STRIDE = NODE_HEIGHT + GAP_Y;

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

function connector(edge: VisualEdge, from: Slot, to: Slot, track: number): Wire {
  const x = from.x + NODE_WIDTH, y = from.y + NODE_HEIGHT / 2;
  const u = to.x, v = to.y + NODE_HEIGHT / 2;
  const wire = { edge, startX: x, startY: y, endX: u, endY: v };
  if (u - x <= GAP_X) {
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
export function workflowLayout(stages: VisualStage[], edges: VisualEdge[]) {
  const slots = new Map<string, Slot>();
  const groups: BranchGroup[] = [];
  const paths: Wire[] = [];
  const rows = Math.max(1, ...stages.map(column => column.nodes.length));
  const width = stages.length * PITCH - GAP_X + 2 * INSET;
  const top = edges.some(edge => edge.toStage - edge.fromStage > 1) ? 86 : 56;
  const height = rows * STRIDE - GAP_Y + top + 26;
  let group: BranchGroup | undefined;
  for (const [index, column] of stages.entries()) {
    const x = INSET + index * PITCH;
    const y = top + (rows - column.nodes.length) * STRIDE / 2;
    const count = column.nodes.length;
    if (count === 1) group = undefined;
    else if (!group) {
      group = { left: x - 24, top: y - 56, count, width: NODE_WIDTH + 48, height: count * STRIDE - GAP_Y + 82 };
      groups.push(group);
    } else {
      group.width += PITCH;
      if (group.count < count) {
        group.top = y - 56;
        group.count = count;
        group.height = count * STRIDE - GAP_Y + 82;
      }
    }
    column.nodes.forEach((node, i) => slots.set(node.nodeId, { node, x, y: y + i * STRIDE }));
  }
  let track = 0;
  for (const edge of edges) {
    const from = slots.get(edge.from), to = slots.get(edge.to);
    if (!from || !to || from.x >= to.x || from.node.round !== to.node.round) continue;
    paths.push(connector(edge, from, to, 4 + (track % 4) * 6));
    if (to.x - from.x > PITCH) track++;
  }
  return { slots, paths, groups, width, height };
}
