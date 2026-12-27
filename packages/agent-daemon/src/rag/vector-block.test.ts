import { expect, it } from "vitest";
import { normalize } from "./vector.js";
import { packBlock, scanBlock, shortlist } from "./vector-block.js";
import { dot, partition, FANOUT, LEAF_SIZE } from "./partitions.js";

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

it("matches a stable full sort when pruning a stream with ties", () => {
  const rows = Array.from({ length: 20000 }, (_, i) => ({ id: String(i), score: (37 * i) % 997 }));
  const candidates = shortlist(128);
  for (const { id, score } of rows) candidates.offer(id, score);
  expect(candidates.best()).toEqual(rows.sort((a, b) => b.score - a.score).slice(0, 128));
});

it("partitions coincident points and opposed directions without losing a posting", () => {
  const points = Array.from({ length: 4096 }, (_, i) => ({ size: 1, sum: Float32Array.of(i % 2 ? -1 : 1, 0) }));
  const groups = partition(points, true);
  expect(groups.every(group => group.length > 0 && group.length <= LEAF_SIZE)).toBe(true);
  expect(new Set(groups.flat()).size).toBe(points.length);
  const branches = partition(groups.map(group => ({ sum: group[0].sum, size: group.length })), false);
  expect(branches.every(group => group.length > 0 && group.length <= FANOUT)).toBe(true);
});
