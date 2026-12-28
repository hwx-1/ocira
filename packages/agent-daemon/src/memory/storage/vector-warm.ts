import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { trainRouter } from "../../rag/partitions.js";
import { decodeVector, type EmbeddingModel } from "../../rag/vector.js";
import { ACTIVE_MEMORY, type MemoryIdentity } from "./records.js";
import type { Member } from "./vector-load.js";
import { ROUTE_BITS, STAGED_LEAVES, vectorTree, type Bucket } from "./vector-tree.js";

// One cell can receive the rest of one input slice before backpressure
// takes effect. Training and materialization never span the entire scope.
const RUN = 160;
const SPLIT_BITS = 4;
type Cell = { bucket: Bucket; prefix: number; depth: number; count: number; route?: (point: Member) => Cell };
type Item = { cell: number; position: number; id: string; embedding: Uint8Array | null };

/** A streaming router. Each filled cell trains the next few levels from its
 * own batch, so even a corpus in topic order can adapt mid-scan. The split
 * happens between input pages. TEMP holds ID addresses, never a copy of text or vectors. */
export function warmLoader(db: Database.Database, identity: MemoryIdentity, model: EmbeddingModel) {
  const tree = vectorTree(db);
  const name = "ocira_routes_" + randomUUID().replaceAll("-", "");
  db.exec(`CREATE TEMP TABLE ${name}(
    bucket TEXT, cell INTEGER, position INTEGER, memory_id TEXT NOT NULL,
    PRIMARY KEY(bucket,cell,position)
  ) WITHOUT ROWID`);
  const put = db.prepare(`INSERT INTO temp.${name} VALUES (?,?,?,?)`);
  const release = db.prepare(`DELETE FROM temp.${name} WHERE bucket=? AND cell=?`);
  // Recheck authorization, exact embedding version and membership when
  // dereferencing IDs. Edits that overtake the scan enter the change queue.
  const source = `SELECT q.cell, q.position, q.memory_id AS id, s.embedding FROM temp.${name} q
    LEFT JOIN memories ON memories.id=q.memory_id AND owner_id=? AND scope=? AND project_path IS ?
      AND bot_id IS ? AND (CASE WHEN pinned=1 THEN 'pinned' ELSE source END)=? AND ${ACTIVE_MEMORY}
    LEFT JOIN memory_search_rows s ON s.memory_id=memories.id AND s.embedding_model=?
      AND NOT EXISTS (SELECT 1 FROM memory_vector_entries e WHERE e.memory_id=q.memory_id)
    WHERE q.bucket=?`;
  const load = db.prepare(`${source} AND q.cell=? ORDER BY q.position`);
  const remaining = db.prepare(`${source} AND (q.cell,q.position)>(?,?) ORDER BY q.cell,q.position LIMIT ${RUN}`);
  const scope = [identity.ownerId, identity.scope, identity.projectPath, identity.botId];
  const roots = new Map<Bucket, Cell>();
  const ready: Cell[] = [];

  function create(bucket: Bucket, depth: number, prefix = 0): Cell {
    return { bucket, prefix, depth, count: 0 };
  }
  function add(bucket: Bucket, points: Member[]) {
    if (!points.length) return;
    let root = roots.get(bucket);
    if (!root) roots.set(bucket, root = create(bucket, 0));
    for (const point of points) {
      let cell = root;
      while (cell.route) cell = cell.route(point);
      put.run(bucket, cell.prefix, ++cell.count, point.id);
      if (cell.count === RUN) ready.push(cell);
    }
  }

  function read(rows: Item[]): Member[] {
    const points: Member[] = [];
    for (const row of rows) {
      if (!row.embedding) continue;
      const sum = decodeVector(row.embedding, model.dimensions);
      if (!sum) throw new Error("向量构建批次长度不匹配");
      points.push({ id: row.id, size: 1, sum });
    }
    return points;
  }

  function flush() {
    const cell = ready.shift();
    if (!cell) return false;
    const points = read(load.all(...scope, cell.bucket, model.version, cell.bucket, cell.prefix) as Item[]);
    release.run(cell.bucket, cell.prefix);
    cell.count = 0;
    if (cell.depth < ROUTE_BITS && points.length > 12) {
      const width = Math.min(SPLIT_BITS, ROUTE_BITS - cell.depth);
      // Every child owns a disjoint interval of routing prefixes. Only
      // the separating planes, counters and routed IDs survive a yield.
      const children: Cell[] = [];
      const route = trainRouter(points, width);
      cell.route = point => {
        const index = route(point);
        return children[index] ??= create(cell.bucket, cell.depth + width,
          cell.prefix + index * 2 ** (ROUTE_BITS - cell.depth - width));
      };
    }
    tree.stage(identity, cell.bucket, points, cell.prefix);
    return true;
  }

  // Merge sparse tails in routing order before promoting leaves. Resume
  // after the last visited address even if every ID in a slice was edited.
  let parent = STAGED_LEAVES, prefix = -1, position = -1;
  let draining = true;
  function step() {
    const bucket = roots.keys().next().value;
    if (!bucket) return true;
    if (draining) {
      const tail = remaining.all(...scope, bucket, model.version, bucket, prefix, position) as Item[];
      if (tail.length) {
        const last = tail[tail.length - 1];
        tree.stage(identity, bucket, read(tail), tail[0].cell);
        prefix = last.cell;
        position = last.position;
        return false;
      }
      draining = false;
    }
    parent = tree.promote(identity, bucket, parent);
    if (parent === 0) {
      roots.delete(bucket);
      parent = STAGED_LEAVES;
      draining = true;
      prefix = position = -1;
    }
    return !roots.size;
  }

  function dispose() {
    roots.clear();
    ready.length = 0;
    db.exec(`DROP TABLE IF EXISTS temp.${name}`);
  }
  return { add, flush, step, dispose };
}
