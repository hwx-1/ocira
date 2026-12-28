import { FANOUT, type Cluster } from "./partitions.js";
import { decodeVector, encodeVector } from "./vector.js";

interface Child extends Cluster { id: number; leaf: number }
export interface RoutingBlock { leaf: number; data: Uint8Array }

/** One parent, at most FANOUT children. Keep the exact Float32 sums beside
 * two safe integers encoded as LE doubles. Match the child index's ID order
 * even when the partitioner returned a different clustering order. */
export function packRoutes(children: readonly Child[]): RoutingBlock {
  if (!children.length || children.length > FANOUT) throw new Error("向量分支子节点数量异常");
  const { leaf, sum } = children[0];
  const stride = 16 + sum.byteLength;
  const data = Buffer.allocUnsafe(children.length * stride);
  let pos = 0;
  for (const child of children.slice().sort((a, b) => a.id - b.id)) {
    if (child.sum.length !== sum.length || child.leaf !== leaf) throw new Error("向量子节点结构不一致");
    data.writeDoubleLE(child.id, pos);
    data.writeDoubleLE(child.size, pos + 8);
    data.set(encodeVector(child.sum), pos + 16);
    pos += stride;
  }
  return { leaf, data };
}

/** Missing blocks (including old trees) or inconsistent lengths and counts
 * fall back to the authoritative child rows for just this parent. */
export function routeChildren<B extends string>(
  parent: { id: number; size: number; bucket: B }, { leaf, data }: RoutingBlock, dimensions: number
) {
  const stride = dimensions + 4;
  if (!data?.byteLength || data.byteLength % (stride * 4) || data.byteLength > FANOUT * stride * 4 ||
      (leaf !== 0 && leaf !== 1)) return;
  const floats = decodeVector(data, data.byteLength / 4);
  if (!floats) return;
  const fields = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const children = [];
  let total = 0, previous = 0;
  for (let pos = 0; pos < floats.length; pos += stride) {
    const id = fields.getFloat64(4 * pos, true);
    const size = fields.getFloat64(4 * pos + 8, true);
    if (!Number.isSafeInteger(id) || id <= previous || id === parent.id || !Number.isSafeInteger(size) || size <= 0) return;
    children.push({ id, parent: parent.id, bucket: parent.bucket, size, leaf,
      sum: floats.subarray(pos + 4, pos + stride) });
    previous = id;
    total += size;
  }
  if (total === parent.size) return children;
}
