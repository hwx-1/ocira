import type Database from "better-sqlite3";
import { routingScore, combine, direction, dot, partition, LEAF_SIZE, type Cluster } from "../../rag/partitions.js";
import { packBlock, scanBlock, shortlist, type VectorBlock } from "../../rag/vector-block.js";
import { packRoutes, routeChildren, type RoutingBlock } from "../../rag/route-block.js";
import { decodeVector, encodeVector } from "../../rag/vector.js";
import { ACTIVE_MEMORY, type MemoryIdentity } from "./records.js";
import { leafBuilder, type Member } from "./vector-load.js";

export type Bucket = "manual" | "automatic" | "pinned";
export const ROUTE_BITS = 14;
const ROUTES = 2 ** ROUTE_BITS;
export const STAGED_LEAVES = -3;
interface Page extends Cluster { id: number; parent: number; leaf: number; bucket: Bucket }
type StoredPage = Omit<Page, "sum"> & { total: Uint8Array };
export interface VectorSearchStats {
  indexed: number;
  routed: number;
  routeBlocks?: number;
  unpackedParents?: number;
  scored: number;
  coarse?: number;
  rebuilt: number;
}

const key = (identity: MemoryIdentity) => [identity.scope, identity.scopeId] as const;
const fields = "id,parent,leaf,bucket,size,total";
const page = ({ id, parent, bucket, leaf, size, total }: StoredPage): Page => ({
  id, parent, bucket, leaf, size, sum: decodeVector(total, total.byteLength / 4)!
});
const EXACT_LIMIT = 512;
const MAX_PROBES = 1536;
const MAX_BRANCHES = 480;
const MAX_COARSE = 81920;
const REFINE = 128;
const proximity = (query: Float32Array, pages: Page[]) => pages
  .map(node => ({ node, score: routingScore(query, node) }))
  .sort((a, b) => b.score - a.score || a.node.size - b.node.size || a.node.id - b.node.id)
  .map(item => item.node);

/** Disk-backed hierarchical inverted lists. Each scope and pin/source bucket
 * has its own root. Only statement handles live outside the SQLite transaction. */
function openTree(db: Database.Database) {
  const children = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE scope=? AND owner=? AND parent=? ORDER BY id`);
  const get = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE id=? AND scope=? AND owner=?`);
  const create = db.prepare(`INSERT INTO memory_vector_nodes(scope,owner,bucket,parent,leaf,size,total) VALUES (?,?,?,?,?,?,?)`);
  const update = db.prepare("UPDATE memory_vector_nodes SET size=?,total=?,dirty=0 WHERE id=?");
  const remove = db.prepare("DELETE FROM memory_vector_nodes WHERE id=?");
  const dirty = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE scope=? AND owner=? AND dirty=1 LIMIT 1`);
  const relocate = db.prepare("UPDATE memory_vector_nodes SET parent=? WHERE id=?");
  const attach = db.prepare("UPDATE OR FAIL memory_vector_entries SET leaf=? WHERE memory_id IN (SELECT value FROM json_each(?)) AND leaf IS NOT ?");
  const publish = db.prepare(`INSERT OR FAIL INTO memory_vector_entries(memory_id,scope,owner,leaf)
    SELECT value,?,?,? FROM json_each(?)`);
  const readBlock = db.prepare("SELECT ids,codes FROM memory_vector_blocks WHERE leaf=?");
  const writeBlock = db.prepare(`INSERT INTO memory_vector_blocks(leaf,ids,codes) VALUES(?,?,?)
    ON CONFLICT(leaf) DO UPDATE SET ids=excluded.ids,codes=excluded.codes`);
  const writeRoutes = db.prepare(`INSERT INTO memory_vector_routes(parent,scope,owner,leaf,data) VALUES(?,?,?,?,?)
    ON CONFLICT(parent) DO UPDATE SET scope=excluded.scope,owner=excluded.owner,leaf=excluded.leaf,data=excluded.data`);
  function publishRoutes(identity: MemoryIdentity, parent: number, children: Page[]) {
    const { leaf, data } = packRoutes(children);
    writeRoutes.run(parent, ...key(identity), leaf, data);
  }
  const clearOutliers = db.prepare("DELETE FROM memory_vector_outliers WHERE leaf=?");
  const outlier = db.prepare("INSERT INTO memory_vector_outliers(leaf,memory_id,scope,owner,bucket,similarity) VALUES(?,?,?,?,?,?)");
  const rare = db.prepare(`SELECT memory_id AS id FROM memory_vector_outliers
    WHERE scope=? AND owner=? AND bucket=? ORDER BY similarity,memory_id LIMIT 32`);
  function pack(identity: MemoryIdentity, leaf: Page, points: Member[], prior?: VectorBlock) {
    const { ids, codes } = packBlock(points, prior);
    writeBlock.run(leaf.id, ids, codes);
    // A rare topic can be far from its assigned centroid. Retain a bounded
    // independent route to the most distant points, refreshed on each split.
    if (!prior) clearOutliers.run(leaf.id);
    const axis = direction(leaf);
    for (const point of points) {
      const similarity = dot(axis, point.sum);
      if (similarity < 0.55) outlier.run(leaf.id, point.id, ...key(identity), leaf.bucket, similarity);
    }
  }
  const members = db.prepare(`SELECT e.memory_id AS id,s.embedding FROM memory_vector_entries e
    CROSS JOIN memory_search_rows s ON s.memory_id=e.memory_id WHERE e.leaf=? ORDER BY e.memory_id`);

  function descendants(identity: MemoryIdentity, parent: number) {
    return (children.all(...key(identity), parent) as StoredPage[]).map(page);
  }
  function contents(id: number): Member[] {
    const rows = members.all(id) as { id: string; embedding: Uint8Array }[];
    return rows.map(row => ({ id: row.id, size: 1, sum: decodeVector(row.embedding, row.embedding.byteLength / 4)! }));
  }
  function save(id: number, values: Cluster) {
    update.run(values.size, encodeVector(values.sum), id);
  }
  function allocate(identity: MemoryIdentity, bucket: Bucket, parent: number, leaf: number, values: Cluster) {
    return Number(create.run(...key(identity), bucket, parent, leaf, values.size, encodeVector(values.sum)).lastInsertRowid);
  }

  // An edit removes the old posting in a trigger. Recompute only affected
  // pages and their ancestors. No deleted vector remains in a routing sum.
  function repair(identity: MemoryIdentity, limit = Infinity) {
    for (;;) {
      let row = dirty.get(...key(identity)) as StoredPage | undefined;
      if (!row) return true;
      if (limit-- <= 0) return false;
      while (row) {
        const children = row.leaf ? contents(row.id) : descendants(identity, row.id);
        if (children.length) {
          const values = combine(children);
          save(row.id, values);
          if (row.leaf) pack(identity, { ...row, ...values }, children as Member[]);
          else publishRoutes(identity, row.id, children as Page[]);
        } else remove.run(row.id);
        row = row.parent > 0 ? get.get(row.parent, ...key(identity)) as StoredPage | undefined : undefined;
      }
    }
  }

  function write(identity: MemoryIdentity, bucket: Bucket, node: Page | undefined, leaf: number, values: Cluster): Page {
    if (node) {
      save(node.id, values);
      return { ...node, ...values };
    }
    const id = allocate(identity, bucket, 0, leaf, values);
    return { id, parent: 0, leaf, bucket, ...values };
  }

  // Route either individual updates or completed leaves. In the latter case
  // the old leaves stay intact and only their common ancestors are rewritten.
  function extend<T extends Cluster>(identity: MemoryIdentity, bucket: Bucket, points: T[],
    root: Page | undefined, appendLeaf: (node: Page | undefined, points: T[]) => Page[]) {
    if (!points.length) return;
    function branches(node: Page | undefined, pages: Page[]) {
      return partition(pages, false).map((group, i) => {
        const parent = write(identity, bucket, i === 0 ? node : undefined, 0, combine(group));
        for (const child of group) if (child.parent !== parent.id) relocate.run(parent.id, child.id);
        publishRoutes(identity, parent.id, group);
        return parent;
      });
    }

    function append(node: Page | undefined, additions: T[]): Page[] {
      if (!node || node.leaf) return appendLeaf(node, additions);
      const pages = descendants(identity, node.id);
      const axes = pages.map(direction);
      const groups = pages.map((): T[] => []);
      for (const point of additions) {
        let best = 0, score = -Infinity;
        for (let i = 0; i < pages.length; i++) {
          const value = dot(point.sum, axes[i]);
          if (value > score || (value === score &&
            pages[i].size + groups[i].length < pages[best].size + groups[best].length)) {
            score = value;
            best = i;
          }
        }
        groups[best].push(point);
      }
      return branches(node, pages.flatMap((child, i) => groups[i].length ? append(child, groups[i]) : [child]));
    }

    let level = append(root, points);
    while (level.length > 1) level = branches(undefined, level);
  }

  function insertMany(identity: MemoryIdentity, bucket: Bucket, points: Member[]) {
    if (!points.length) return;
    const root = descendants(identity, 0).find(item => item.bucket === bucket);
    extend(identity, bucket, points, root, (node, additions) => {
      // Ordinary appends copy the existing compact bytes as-is.
      const prior = node && node.size + additions.length <= LEAF_SIZE
        ? readBlock.get(node.id) as VectorBlock | undefined : undefined;
      const members = node && !prior ? contents(node.id).concat(additions) : additions;
      return partition(members, true).map((group, i) => {
        const values = prior && node ? combine([node, ...group]) : combine(group);
        const leaf = write(identity, bucket, i === 0 ? node : undefined, 1, values);
        attach.run(leaf.id, JSON.stringify(group.map(p => p.id)), leaf.id);
        pack(identity, leaf, group, prior);
        return leaf;
      });
    });
  }

  function materialize(identity: MemoryIdentity, bucket: Bucket, group: Member[], fresh: boolean, parent = 0): Page {
    const values = combine(group);
    const id = allocate(identity, bucket, parent, 1, values);
    const leaf = { id, parent, leaf: 1, bucket, ...values };
    const ids = JSON.stringify(group.map(p => p.id));
    const result = fresh ? publish.run(...key(identity), id, ids) : attach.run(id, ids, id);
    if (result.changes !== group.length) throw new Error("向量分区的记录数量不匹配");
    pack(identity, leaf, group);
    return leaf;
  }

  // A loader belongs to one transaction. Materialize each block just once
  // and keep only leaf sums across batches. Internal levels are built over
  // all batches together, never one independent search tree per chunk.
  function bulk(identity: MemoryIdentity, fresh = false) {
    const roots = descendants(identity, 0);
    const loaders = new Map<Bucket, ReturnType<typeof start>>();
    function start(bucket: Bucket) {
      const pages: Page[] = [];
      const builder = leafBuilder(db, group => {
        pages.push(materialize(identity, bucket, group, fresh));
      });
      return { pages, builder };
    }
    return {
      add(bucket: Bucket, points: Member[]) {
        if (!points.length) return;
        let loader = loaders.get(bucket);
        if (!loader) loaders.set(bucket, loader = start(bucket));
        loader.builder.add(points);
      },
      finish() {
        for (const [bucket, { builder, pages }] of loaders) {
          builder.finish();
          const root = roots.find(node => node.bucket === bucket);
          extend(identity, bucket, pages, root, (old, group) => old ? [old, ...group] : group);
        }
      }
    };
  }

  // Parent 0 is visible to search. Negative keys sort staged leaves by
  // routing prefix (within each bucket). Interleaved arrival order would
  // merge unrelated leaves before the query starts selecting branches.
  // The next two internal levels alternate between private keys -1 and -2.
  const base: Record<Bucket, number> = {
    pinned: -2 - ROUTES, manual: -2 - 2 * ROUTES, automatic: -2 - 3 * ROUTES
  };
  const childrenAt = `FROM memory_vector_nodes WHERE scope=? AND owner=?
    AND parent BETWEEN ? AND ? AND bucket=?`;
  const level = db.prepare(`SELECT ${fields} ${childrenAt} ORDER BY parent,bucket,id LIMIT 128`);
  const hasLevel = db.prepare(`SELECT 1 ${childrenAt} LIMIT 1`);
  function stage(identity: MemoryIdentity, bucket: Bucket, run: Member[], prefix: number) {
    if (!run.length) return;
    if (prefix < 0 || prefix >= ROUTES) throw new Error("向量路由分组超出范围");
    for (const group of partition(run, true)) materialize(identity, bucket, group, true, base[bucket] + prefix);
  }
  function promote(identity: MemoryIdentity, bucket: Bucket, from: number): number {
    const to = from === -1 ? -2 : -1;
    const first = from === STAGED_LEAVES ? base[bucket] : from;
    const last = from === STAGED_LEAVES ? first + ROUTES - 1 : from;
    const children = (level.all(...key(identity), first, last, bucket) as StoredPage[]).map(page);
    if (children.length <= 1 && !hasLevel.get(...key(identity), to, to, bucket)) {
      if (children.length) relocate.run(0, children[0].id);
      return 0;
    }
    if (children.length) {
      for (const group of partition(children, false)) {
        const id = allocate(identity, bucket, to, 0, combine(group));
        for (const child of group) relocate.run(id, child.id);
        publishRoutes(identity, id, group);
      }
    }
    return hasLevel.get(...key(identity), first, last, bucket) ? from : to;
  }

  const idsInLeaf = db.prepare("SELECT memory_id AS id FROM memory_vector_entries WHERE leaf=?");
  // One bounded set of index seeks per level. Keep the JSON input outermost
  // after ANALYZE and join blocks by ordinal, independent of SQL row order.
  const levelRows = db.prepare(`SELECT n.id,n.parent,n.leaf,n.bucket,n.size,n.total
    FROM json_each(?) parents CROSS JOIN memory_vector_nodes n INDEXED BY idx_memory_vector_children
    ON n.parent=parents.value WHERE n.scope=? AND n.owner=?`);
  const packedRoutes = db.prepare(`SELECT request.key AS ordinal,r.leaf,r.data FROM json_each(?) request
    LEFT JOIN memory_vector_routes r ON r.parent=request.value AND r.scope=? AND r.owner=?`);
  function routeLevel(identity: MemoryIdentity, parents: Page[], dimensions: number, stats?: VectorSearchStats) {
    const ids = JSON.stringify(parents.map(node => node.id));
    const matches = packedRoutes.all(ids, ...key(identity)) as (RoutingBlock & { ordinal: number })[];
    const groups: Page[][] = [];
    const missing = new Map<number, Page[]>();
    for (const match of matches) {
      const parent = parents[match.ordinal];
      const packed = routeChildren(parent, match, dimensions);
      groups[match.ordinal] = packed ?? [];
      if (!packed) missing.set(parent.id, groups[match.ordinal]);
    }
    if (stats) {
      stats.routeBlocks = (stats.routeBlocks ?? 0) + matches.length - missing.size;
      stats.unpackedParents = (stats.unpackedParents ?? 0) + missing.size;
    }
    if (missing.size) {
      const rows = levelRows.all(JSON.stringify([...missing.keys()]), ...key(identity)) as StoredPage[];
      for (const row of rows) missing.get(row.parent)!.push(page(row));
    }
    const children: Page[] = [];
    for (const group of groups) for (const child of group) children.push(child);
    return children;
  }
  const blocks = db.prepare(`SELECT hits.key AS ordinal,b.ids,b.codes FROM json_each(?) hits
    LEFT JOIN memory_vector_blocks b ON b.leaf=hits.value`);
  const documents = db.prepare(`
    SELECT m.id, m.updated_at AS updatedAt, s.embedding
    FROM json_each(?) ids
    CROSS JOIN memory_search_rows s ON s.memory_id=ids.value
    CROSS JOIN memories m ON m.id=s.memory_id
    WHERE m.owner_id=? AND m.scope=? AND m.project_path IS ? AND m.bot_id IS ? AND s.embedding_model=?
      AND (CASE WHEN m.pinned=1 THEN 'pinned' ELSE m.source END)=?
      AND ${ACTIVE_MEMORY.replace("memories.id", "m.id")}`);

  function search(identity: MemoryIdentity, generation: string, query: Float32Array,
    visit: (bucket: Bucket, id: string, updatedAt: number, vector: Float32Array) => void, stats?: VectorSearchStats) {
    for (const root of descendants(identity, 0)) {
      const exact = root.size <= EXACT_LIMIT;
      // Probe more leaves near the bottom than internal branches. The
      // occupancy bound prevents scanning an entire small, nearly full tree.
      const width = exact ? Infinity : Math.min(MAX_PROBES, Math.ceil(Math.sqrt(root.size) * 1.536),
        Math.ceil(root.size / LEAF_SIZE) - 1);
      if (stats) stats.indexed += root.size;
      let level = [root];
      while (level.length && !level[0].leaf) {
        const next = routeLevel(identity, level, query.length, stats);
        if (stats) stats.routed += next.length;
        const limit = next[0]?.leaf ? width : Math.min(width, MAX_BRANCHES);
        level = next.length > limit ? proximity(query, next).slice(0, limit) : next;
      }
      const estimates = shortlist(REFINE);
      const ids: string[] = [];
      const fallback: number[] = [];
      if (exact) {
        for (const leaf of level) fallback.push(leaf.id);
      } else {
        const probes = [];
        let remaining = MAX_COARSE;
        for (const leaf of level) {
          if (leaf.size > remaining) break;
          remaining -= leaf.size;
          probes.push(leaf.id);
        }
        const rows = blocks.iterate(JSON.stringify(probes)) as Iterable<VectorBlock & { ordinal: number }>;
        for (const block of rows) {
          const leaf = level[block.ordinal];
          if (block.codes && scanBlock(query, block, leaf.size, estimates.offer, estimates.floor)) {
            if (stats) stats.coarse = (stats.coarse ?? 0) + leaf.size;
          } else fallback.push(leaf.id);
        }
      }
      for (const leaf of fallback) {
        for (const row of idsInLeaf.all(leaf) as { id: string }[]) ids.push(row.id);
      }
      const extras = new Set<string>();
      if (!exact) for (const row of rare.all(...key(identity), root.bucket) as { id: string }[]) extras.add(row.id);
      for (const hit of estimates.best()) {
        extras.add(hit.id);
        if (extras.size >= REFINE) break;
      }
      ids.push(...extras);
      const rows = documents.iterate(JSON.stringify(ids), identity.ownerId, identity.scope, identity.projectPath, identity.botId, generation, root.bucket);
      for (const row of rows as Iterable<{ id: string; updatedAt: number; embedding: Uint8Array }>) {
        const vector = decodeVector(row.embedding, query.length);
        if (stats) stats.scored++;
        if (vector) visit(root.bucket, row.id, row.updatedAt, vector);
      }
    }
  }

  return { insertMany, bulk, stage, promote, repair, search, hasDirty: (identity: MemoryIdentity) => !!dirty.get(...key(identity)) };
}

const trees = new WeakMap<Database.Database, ReturnType<typeof openTree>>();
export function vectorTree(db: Database.Database) {
  let tree = trees.get(db);
  if (!tree) { tree = openTree(db); trees.set(db, tree); }
  return tree;
}
