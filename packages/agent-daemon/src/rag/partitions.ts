import { normalize } from "./vector.js";

/** A branch stores the sum of its unit vectors. Subtrees can be merged and
 * split without reading descendants, even when child sizes differ sharply. */
export interface Cluster { sum: Float32Array; size: number }

export const LEAF_SIZE = 64;
export const FANOUT = 16;

export function combine(points: readonly Cluster[]): Cluster {
  const sum = new Float32Array(points[0].sum.length);
  let size = 0;
  for (const point of points) {
    size += point.size;
    for (let i = 0; i < sum.length; i++) sum[i] += point.sum[i];
  }
  return { sum, size };
}

/** Rank routes, never documents. For unit vectors, 1 - |mean|² measures
 * dispersion. Allow a mixed cluster some angular slack, strongest away
 * from the query axis. This estimate cannot change the cosine cutoff. */
export function routingScore(query: Float32Array, cluster: Cluster): number {
  let dot = 0;
  let norm = 0;
  const value = cluster.sum;
  for (let i = 0; i < value.length; i++) {
    dot += query[i] * value[i];
    norm += value[i] * value[i];
  }
  if (!norm) return 0;
  const cosine = dot / Math.sqrt(norm);
  const variance = Math.max(0, 1 - norm / (cluster.size * cluster.size));
  return cosine + 0.2 * Math.sqrt(variance * Math.max(0, 1 - cosine * cosine));
}

export const direction = (point: Cluster) => normalize(point.sum.slice()) ?? point.sum;

export function dot(a: Float32Array, b: Float32Array) {
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i] * b[i];
  return score;
}

/** Deterministic bisecting spherical k-means. Split only one overflowing
 * page. Internal pages retain minimum fanout. Identical points split evenly. */
export function bisect<T extends Cluster>(points: readonly T[], leaf: boolean): [T[], T[]] {
  return divide(points, leaf);
}

function divide<T extends Cluster>(points: readonly T[], leaf: boolean,
  centers?: ReadonlyMap<T, Float32Array>): [T[], T[]] {
  const axes = points.map(point => leaf ? point.sum : centers?.get(point) ?? direction(point));
  const farthest = (from: Float32Array) => {
    let least = Infinity;
    let selected = axes[0];
    for (const axis of axes) {
      const similarity = dot(from, axis);
      if (similarity < least) { least = similarity; selected = axis; }
    }
    return selected;
  };
  let a = farthest(direction(combine(points)));
  let b = farthest(a);
  let halves: [T[], T[]];
  for (let pass = 0; ; pass++) {
    // One projection onto the bisector replaces two normalized distances.
    // Sort only when enforcing occupancy or splitting coincident points.
    const plane = new Float32Array(a.length);
    for (let i = 0; i < plane.length; i++) plane[i] = a[i] - b[i];
    const margins = axes.map(axis => dot(plane, axis));
    halves = [[], []];
    for (let i = 0; i < points.length; i++) halves[margins[i] > 0 ? 0 : 1].push(points[i]);
    const min = leaf && points.length <= LEAF_SIZE * 2 ? 1 : Math.floor(points.length / 4);
    if (Math.min(halves[0].length, halves[1].length) < min) {
      const order = points.map((_, i) => i).sort((x, y) => margins[y] - margins[x]);
      const cut = margins[order[0]] - margins[order[order.length - 1]] < 1e-6
        ? Math.floor(points.length / 2) : Math.max(min, Math.min(points.length - min, halves[0].length));
      halves = [order.slice(0, cut).map(i => points[i]), order.slice(cut).map(i => points[i])];
    }
    if (pass === 2) return halves;
    a = direction(combine(halves[0]));
    b = direction(combine(halves[1]));
  }
}

export function partition<T extends Cluster>(items: T[], leaf: boolean): T[][] {
  const limit = leaf ? LEAF_SIZE : FANOUT;
  if (items.length <= limit) return [items];
  // Each split reuses the same children. Normalize internal sums once per
  // level and keep their unmodified, size-weighted sums for the next one.
  // Leaf members already carry unit vectors and need no cache.
  const centers = leaf ? undefined : new Map(items.map(point => [point, direction(point)]));
  const result: T[][] = [];
  function split(group: T[]) {
    if (group.length <= limit) { result.push(group); return; }
    const [left, right] = divide(group, leaf, centers);
    split(left);
    split(right);
  }
  split(items);
  return result;
}

/** Learn a bounded binary routing tree from the first page. Every following
 * page uses the same planes. This keeps similar points in one run even if
 * they occur very far apart in the input, without comparing every centroid. */
export function trainRouter(sample: Cluster[], maxDepth = 10) {
  type Route = { cell: number } | { plane: Float32Array; left: Route; right: Route };
  let cells = 0;
  function train(items: Cluster[], depth: number): Route {
    if (depth >= maxDepth || items.length < 12) return { cell: cells++ };
    const [left, right] = bisect(items, true);
    const plane = direction(combine(left));
    const other = direction(combine(right));
    for (let i = 0; i < plane.length; i++) plane[i] -= other[i];
    return { plane, left: train(left, depth + 1), right: train(right, depth + 1) };
  }
  const root = train(sample, 0);
  return (point: Cluster) => {
    let node = root;
    while ("plane" in node) node = dot(node.plane, point.sum) > 0 ? node.left : node.right;
    return node.cell;
  };
}
