import { expect, it } from "vitest";
import { normalize } from "./vector.js";
import { packBlock, scanBlock, shortlist } from "./vector-block.js";
import { packRoutes, routeChildren } from "./route-block.js";
import { bisect, dot, partition, routingScore, trainRouter, FANOUT, LEAF_SIZE } from "./partitions.js";

it("preserves signed scalar codes, per-vector scales, and arbitrary IDs across appends", () => {
  const points = [[-1, 0, 0], [2, -3, 1], [1, 1, 1]].map((v, i) => ({
    id: `id,@"${i}中文`, sum: normalize(Float32Array.from(v))!
  }));
  const initial = packBlock(points.slice(0, 2));
  const block = packBlock(points.slice(2), initial);
  expect(block).toEqual(packBlock(points));
  expect(initial.codes.byteLength).toBe(14);
  const query = points[1].sum;
  const scores: { id: string; score: number }[] = [];
  const offer = (id: string, score: number) => scores.push({ id, score });
  expect(scanBlock(query, { ...block, codes: block.codes.slice(1) }, 3, offer)).toBe(false);
  expect(scanBlock(query, { ...block, ids: "[" }, 3, offer)).toBe(false);
  expect(scanBlock(query, block, 3, offer)).toBe(true);
  expect(scores.map(row => row.id)).toEqual(points.map(point => point.id));
  scores.forEach(({ score }, i) => expect(Math.abs(score - dot(query, points[i].sum))).toBeLessThan(0.005));
});

it("round trips exact child sums, IDs above 32 bits and unaligned route blocks in child order", () => {
  const parent = { id: 90, size: 110, bucket: "automatic" };
  const children = [
    { id: 2 ** 40 + 13, size: 60, leaf: 1, sum: Float32Array.of(1.125, .123, -.567) },
    { id: 8, size: 50, leaf: 1, sum: Float32Array.of(.328, -.83, -0) }
  ];
  const block = packRoutes(children);
  const data = Buffer.concat([Buffer.of(0), block.data]).subarray(1);
  expect(routeChildren(parent, { ...block, data }, 3)).toEqual(
    children.slice().reverse().map(row => ({ ...row, parent: 90, bucket: "automatic" })));
  expect(routeChildren(parent, { ...block, data: data.slice(1) }, 3)).toBeUndefined();
  expect(routeChildren({ ...parent, size: 109 }, block, 3)).toBeUndefined();
  expect(routeChildren(parent, { ...block, leaf: 2 }, 3)).toBeUndefined();
  data.writeDoubleLE(8, 28);
  expect(routeChildren(parent, { ...block, data }, 3)).toBeUndefined();
  expect(() => packRoutes(Array(FANOUT + 1).fill(children[0]))).toThrow();
  expect(() => packRoutes([children[0], { ...children[1], leaf: 0 }])).toThrow();
});

it("matches a stable full sort when pruning a stream with ties", () => {
  const rows = Array.from({ length: 20000 }, (_, i) => ({ id: String(i), score: (37 * i) % 997 }));
  const candidates = shortlist(128);
  for (const { id, score } of rows) candidates.offer(id, score);
  expect(candidates.best()).toEqual(rows.sort((a, b) => b.score - a.score).slice(0, 128));
});

it("rejects whole blocks without decoding IDs and scores a non-aligned tail after the cutoff", () => {
  const query = normalize(Float32Array.of(1, -2, 0, 0, 3, 4, 5))!;
  const points = [
    { id: "opposite", sum: query.map(v => -v) },
    { id: "tail", sum: normalize(Float32Array.of(0, 0, 0, 0, 3, 4, 5))! }
  ];
  const block = packBlock(points);
  const hits = shortlist(1);
  const irrelevant = { ...block, get ids(): string { throw new Error("unexpected ID decode"); } };
  expect(scanBlock(query, irrelevant, 2, hits.offer, 1.1)).toBe(true);
  expect(hits.best()).toEqual([]);
  expect(scanBlock(query, block, 2, hits.offer, 0.2)).toBe(true);
  expect(hits.best()[0].id).toBe("tail");
  expect(hits.floor).toBeCloseTo(dot(query, points[1].sum), 2);
});

it("reuses branch directions without changing weighted splits or retaining stale sums", () => {
  const pages = Array.from({ length: 547 }, (_, id) => {
    const size = id % LEAF_SIZE + 1;
    const sum = id % 17 ? Float32Array.of(size / 2, id % 7, id % 3 - 1) : new Float32Array(3);
    return { id, size, sum };
  });
  function reference(group: typeof pages): number[][] {
    if (group.length <= FANOUT) return [group.map(p => p.id)];
    return bisect(group, false).flatMap(reference);
  }
  for (const sign of [1, -1]) {
    pages[0].sum[0] = sign;
    const input = pages.map(p => p.sum.slice());
    expect(partition(pages, false).map(group => group.map(p => p.id))).toEqual(reference(pages));
    expect(pages.map(p => p.sum)).toEqual(input);
  }
});

it("reuses deterministic planes across batches without mutating stored points", () => {
  const x = Float32Array.of(1, 0);
  const y = Float32Array.of(0, 1);
  const sample = Array.from({ length: 256 }, (_, i) => ({ size: 1, sum: i % 2 ? x : y }));
  const route = trainRouter(sample);
  const replay = trainRouter(sample);
  expect(route(sample[0])).not.toBe(route(sample[1]));
  expect(sample.map(route)).toEqual(sample.map(replay));
  expect(route({ size: 1, sum: y.slice() })).toBe(route(sample[0]));
  expect(x).toEqual(Float32Array.of(1, 0));
  expect(y).toEqual(Float32Array.of(0, 1));
  expect(routingScore(x, { sum: Float32Array.of(0, 0), size: 2 })).toBe(0);
  expect(routingScore(x, { sum: x, size: 1 })).toBe(1);
  expect(routingScore(x, { sum: y, size: 2 })).toBeGreaterThan(0);
});

it("partitions coincident points and opposed directions without losing a posting", () => {
  const points = Array.from({ length: 4096 }, (_, i) => ({ size: 1, sum: Float32Array.of(i % 2 ? -1 : 1, 0) }));
  const groups = partition(points, true);
  expect(groups.every(group => group.length > 0 && group.length <= LEAF_SIZE)).toBe(true);
  expect(new Set(groups.flat()).size).toBe(points.length);
  const branches = partition(groups.map(group => ({ sum: group[0].sum, size: group.length })), false);
  expect(branches.every(group => group.length > 0 && group.length <= FANOUT)).toBe(true);
});
