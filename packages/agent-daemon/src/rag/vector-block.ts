/** A leaf's compact scan cache. Each signed byte vector has its own LE scale.
 * These scores only select candidates, never enter ranking or thresholding. */
export interface VectorBlock { ids: string; codes: Uint8Array }

export function packBlock(points: readonly { id: string; sum: Float32Array }[], prior?: VectorBlock): VectorBlock {
  const stride = points[0].sum.length + 4;
  const start = prior?.codes.length ?? 0;
  const codes = Buffer.allocUnsafe(start + points.length * stride);
  const ids: string[] = prior ? JSON.parse(prior.ids) : [];
  if (prior) codes.set(prior.codes);
  let offset = start;
  for (const { id, sum } of points) {
    ids.push(id);
    let peak = 0;
    for (let i = 0; i < sum.length; i++) peak = Math.max(peak, Math.abs(sum[i]));
    codes.writeFloatLE(peak / 127, offset);
    offset += 4;
    const scale = peak ? 127 / peak : 0;
    for (let i = 0; i < sum.length; i++) codes[offset++] = Math.round(sum[i] * scale) & 255;
  }
  return { ids: JSON.stringify(ids), codes };
}

interface Estimate { id: string; score: number }

/** Discard weak codes before allocating candidates. Sorting and memory stay
 * bounded by the refinement budget even when thousands of postings match. */
export function shortlist(limit: number) {
  const entries: Estimate[] = [];
  let floor = -Infinity;
  const trim = () => {
    entries.sort((a, b) => b.score - a.score);
    if (entries.length > limit) entries.length = limit;
    if (entries.length === limit) floor = entries[limit - 1].score;
    return entries;
  };
  return {
    offer(id: string, score: number) {
      if (score <= floor) return;
      entries.push({ id, score });
      if (entries.length === limit * 2) trim();
    },
    get floor() { return floor; },
    best: trim
  };
}

export function scanBlock(query: Float32Array, block: VectorBlock, size: number,
  offer: (id: string, score: number) => void, floor = -Infinity) {
  const { codes } = block;
  if (codes.length !== size * (query.length + 4)) return false;
  let ids: string[] | undefined;
  const scales = new DataView(codes.buffer, codes.byteOffset, codes.byteLength);
  const values = new Int8Array(codes.buffer, codes.byteOffset, codes.byteLength);
  let offset = 0;
  for (let row = 0; row < size; row++) {
    const scale = scales.getFloat32(offset, true);
    offset += 4;
    let dot = 0;
    let i = 0;
    for (; i + 3 < query.length; i += 4) {
      dot += query[i] * values[offset] + query[i + 1] * values[offset + 1]
        + query[i + 2] * values[offset + 2] + query[i + 3] * values[offset + 3];
      offset += 4;
    }
    for (; i < query.length; i++) dot += query[i] * values[offset++];
    const score = dot * scale;
    // The shortlist floor only rises. Most later blocks need no ID strings.
    if (score <= floor) continue;
    if (!ids) {
      try { ids = JSON.parse(block.ids); } catch { return false; }
      if (!Array.isArray(ids) || ids.length !== size) return false;
    }
    offer(ids[row], score);
  }
  return true;
}
