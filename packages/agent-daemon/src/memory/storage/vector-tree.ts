import type Database from "better-sqlite3";
import { affinity, combine, direction, dot, partition, LEAF_SIZE, type Cluster } from "../../rag/partitions.js";
import { packBlock, scanBlock, shortlist, type VectorBlock } from "../../rag/vector-block.js";
import { decodeVector, encodeVector } from "../../rag/vector.js";
import { ACTIVE_MEMORY, type MemoryIdentity } from "./records.js";

export type Bucket = "manual" | "automatic" | "pinned";
interface Page extends Cluster { id: number; parent: number; leaf: number; bucket: Bucket }
type StoredPage = Omit<Page, "sum"> & { total: Uint8Array };
export interface Member extends Cluster { id: string }
export interface VectorSearchStats {
  indexed: number;
  routed: number;
  scored: number;
  coarse?: number;
  rebuilt: number;
}

const key = (identity: MemoryIdentity) => [identity.scope, identity.scopeId] as const;
const fields = "id,parent,leaf,bucket,size,total";
const page = ({ total, ...rest }: StoredPage): Page => ({
  ...rest, sum: decodeVector(total, total.byteLength / 4)!
});
const EXACT_LIMIT = 512;
const MAX_PROBES = 1280;
const MAX_BRANCHES = 384;
const REFINE = 128;
const proximity = (query: Float32Array, pages: Page[]) => pages
  .map(node => ({ node, score: affinity(query, node) }))
  .sort((a, b) => b.score - a.score || a.node.size - b.node.size || a.node.id - b.node.id)
  .map(item => item.node);

/** Disk-backed hierarchical inverted lists. Each scope and pin/source bucket
 * has its own root. Only statement handles live outside the SQLite transaction. */
function openTree(db: Database.Database) {
  const children = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE scope=? AND owner=? AND parent=? ORDER BY id`);
  const get = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE id=?`);
  const create = db.prepare(`INSERT INTO memory_vector_nodes(scope,owner,bucket,parent,leaf,size,total) VALUES (?,?,?,?,?,?,?)`);
  const update = db.prepare("UPDATE memory_vector_nodes SET size=?,total=?,dirty=0 WHERE id=?");
  const remove = db.prepare("DELETE FROM memory_vector_nodes WHERE id=?");
  const dirty = db.prepare(`SELECT ${fields} FROM memory_vector_nodes WHERE scope=? AND owner=? AND dirty=1 LIMIT 1`);
  const relocate = db.prepare("UPDATE memory_vector_nodes SET parent=? WHERE id=?");
  const attach = db.prepare("UPDATE memory_vector_entries SET leaf=? WHERE memory_id IN (SELECT value FROM json_each(?)) AND leaf IS NOT ?");
  const readBlock = db.prepare("SELECT ids,codes FROM memory_vector_blocks WHERE leaf=?");
  const writeBlock = db.prepare(`INSERT INTO memory_vector_blocks(leaf,ids,codes) VALUES(?,?,?)
    ON CONFLICT(leaf) DO UPDATE SET ids=excluded.ids,codes=excluded.codes`);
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
  function repair(identity: MemoryIdentity) {
    for (;;) {
      let row = dirty.get(...key(identity)) as StoredPage | undefined;
      if (!row) return;
      while (row) {
        const children = row.leaf ? contents(row.id) : descendants(identity, row.id);
        if (children.length) {
          const values = combine(children);
          save(row.id, values);
          if (row.leaf) pack(identity, { ...row, ...values }, children as Member[]);
        } else remove.run(row.id);
        row = row.parent ? get.get(row.parent) as StoredPage | undefined : undefined;
      }
    }
  }

  // Route a batch against frozen centroids. A touched parent is read and
  // written once, regardless of how many of its children overflow together.
  function insertMany(identity: MemoryIdentity, bucket: Bucket, points: Member[]) {
    if (!points.length) return;
    function write(node: Page | undefined, leaf: number, values: Cluster): Page {
      if (node) {
        save(node.id, values);
        return { ...node, ...values };
      }
      const id = allocate(identity, bucket, 0, leaf, values);
      return { id, parent: 0, leaf, bucket, ...values };
    }

    function branches(node: Page | undefined, pages: Page[]) {
      return partition(pages, false).map((group, i) => {
        const parent = write(i === 0 ? node : undefined, 0, combine(group));
        for (const child of group) if (child.parent !== parent.id) relocate.run(parent.id, child.id);
        return parent;
      });
    }

    function append(node: Page | undefined, additions: Member[]): Page[] {
      if (!node || node.leaf) {
        // Existing vectors are fetched only when splitting or restoring a
        // missing block. Ordinary appends copy the compact bytes as-is.
        const prior = node && node.size + additions.length <= LEAF_SIZE
          ? readBlock.get(node.id) as VectorBlock | undefined : undefined;
        const members = node && !prior ? contents(node.id).concat(additions) : additions;
        return partition(members, true).map((group, i) => {
          const values = prior && node ? combine([node, ...group]) : combine(group);
          const leaf = write(i === 0 ? node : undefined, 1, values);
          attach.run(leaf.id, JSON.stringify(group.map(p => p.id)), leaf.id);
          pack(identity, leaf, group, prior);
          return leaf;
        });
      }
      const pages = descendants(identity, node.id);
      const axes = pages.map(direction);
      const groups = pages.map((): Member[] => []);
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

    const root = descendants(identity, 0).find(item => item.bucket === bucket);
    let level = append(root, points);
    while (level.length > 1) level = branches(undefined, level);
  }

  // Probe compact leaf blocks, then fetch original vectors by primary key.
  // Scope, active provenance, bucket and model are checked on the final read.
  const idsInLeaf = db.prepare("SELECT memory_id AS id FROM memory_vector_entries WHERE leaf=?");
  const documents = db.prepare(`
    SELECT m.id, m.updated_at AS updatedAt, s.embedding
    FROM json_each(?) ids
    CROSS JOIN memory_search_rows s ON s.memory_id=ids.value
    CROSS JOIN memories m ON m.id=s.memory_id
    WHERE m.scope=? AND m.project_path IS ? AND m.bot_id IS ? AND s.embedding_model=?
      AND (CASE WHEN m.pinned=1 THEN 'pinned' ELSE m.source END)=?
      AND ${ACTIVE_MEMORY.replace("memories.id", "m.id")}`);

  function search(identity: MemoryIdentity, generation: string, query: Float32Array,
    visit: (bucket: Bucket, id: string, updatedAt: number, vector: Float32Array) => void, stats?: VectorSearchStats) {
    for (const root of descendants(identity, 0)) {
      const exact = root.size <= EXACT_LIMIT;
      // Probe more leaves near the bottom than internal branches. The
      // occupancy bound prevents scanning an entire small, nearly full tree.
      const width = exact ? Infinity : Math.min(MAX_PROBES, Math.ceil(Math.sqrt(root.size) * 1.28),
        Math.ceil(root.size / LEAF_SIZE) - 1);
      if (stats) stats.indexed += root.size;
      let level = [root];
      while (level.length && !level[0].leaf) {
        const next = level.flatMap(node => descendants(identity, node.id));
        if (stats) stats.routed += next.length;
        const limit = next[0]?.leaf ? width : Math.min(width, MAX_BRANCHES);
        level = next.length > limit ? proximity(query, next).slice(0, limit) : next;
      }
      const estimates = shortlist(REFINE);
      const ids: string[] = [];
      for (const leaf of level) {
        const block = exact ? undefined : readBlock.get(leaf.id) as VectorBlock | undefined;
        if (block && scanBlock(query, block, leaf.size, estimates.offer)) {
          if (stats) stats.coarse = (stats.coarse ?? 0) + leaf.size;
          continue;
        }
        for (const row of idsInLeaf.all(leaf.id) as { id: string }[]) ids.push(row.id);
      }
      const extras = new Set<string>();
      if (!exact) for (const row of rare.all(...key(identity), root.bucket) as { id: string }[]) extras.add(row.id);
      for (const hit of estimates.best()) {
        extras.add(hit.id);
        if (extras.size >= REFINE) break;
      }
      ids.push(...extras);
      const rows = documents.iterate(JSON.stringify(ids), identity.scope, identity.projectPath, identity.botId, generation, root.bucket);
      for (const row of rows as Iterable<{ id: string; updatedAt: number; embedding: Uint8Array }>) {
        const vector = decodeVector(row.embedding, query.length);
        if (stats) stats.scored++;
        if (vector) visit(root.bucket, row.id, row.updatedAt, vector);
      }
    }
  }

  return { insertMany, repair, search, hasDirty: (identity: MemoryIdentity) => !!dirty.get(...key(identity)) };
}

const trees = new WeakMap<Database.Database, ReturnType<typeof openTree>>();
export function vectorTree(db: Database.Database) {
  let tree = trees.get(db);
  if (!tree) { tree = openTree(db); trees.set(db, tree); }
  return tree;
}
