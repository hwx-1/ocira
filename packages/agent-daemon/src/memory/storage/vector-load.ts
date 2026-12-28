import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { partition, trainRouter, type Cluster } from "../../rag/partitions.js";
import { decodeVector, encodeVector } from "../../rag/vector.js";

export interface Member extends Cluster { id: string }

// One 16 MiB input page for 256-dimensional vectors. Recluster runs of up to
// 4 MiB, even if an entire corpus falls on one side of every learned plane.
export const VECTOR_BATCH_SIZE = 16384;
const RUN_SIZE = 4096;

/** Group points across input pages without holding the whole corpus. SQLite
 * owns the temporary file and rolls its creation back with the caller. Only
 * IDs and exact vectors are staged. No texts or user TEMP settings change. */
function runs(db: Database.Database, sample: Member[], emit: (group: Member[]) => void) {
  const route = trainRouter(sample);
  const dimensions = sample[0].sum.length;
  const name = "ocira_runs_" + randomUUID().replaceAll("-", "");
  db.exec(`CREATE TEMP TABLE ${name}(id INTEGER PRIMARY KEY, ids TEXT NOT NULL, data BLOB NOT NULL)`);
  const put = db.prepare(`INSERT INTO temp.${name}(ids,data) VALUES(?,?)`);
  const get = db.prepare(`SELECT ids,data FROM temp.${name} WHERE id=?`);
  const parts: number[][] = [];
  function append(points: Member[]) {
    const groups: Member[][] = [];
    for (const point of points) (groups[route(point)] ??= []).push(point);
    groups.forEach((group, cell) => {
      const data = new Float32Array(group.length * dimensions);
      for (let i = 0; i < group.length; i++) data.set(group[i].sum, i * dimensions);
      const id = put.run(JSON.stringify(group.map(p => p.id)), encodeVector(data)).lastInsertRowid;
      (parts[cell] ??= []).push(Number(id));
    });
  }

  function flush(run: Member[]) {
    for (const group of partition(run, true)) emit(group);
    run.length = 0;
  }
  function finish() {
    for (const cell of parts) {
      if (!cell) continue;
      const run: Member[] = [];
      for (const part of cell) {
        const block = get.get(part) as { ids: string; data: Uint8Array };
        const ids: string[] = JSON.parse(block.ids);
        const data = decodeVector(block.data, ids.length * dimensions);
        if (!data) throw new Error("向量构建批次长度不匹配");
        for (let i = 0; i < ids.length; i++) {
          run.push({ id: ids[i], size: 1, sum: data.subarray(i * dimensions, (i + 1) * dimensions) });
          if (run.length === RUN_SIZE) flush(run);
        }
      }
      if (run.length) flush(run);
    }
    db.exec(`DROP TABLE temp.${name}`);
  }
  append(sample);
  return { append, finish };
}

export function leafBuilder(db: Database.Database, emit: (group: Member[]) => void) {
  const sample: Member[] = [];
  let spill: ReturnType<typeof runs> | undefined;
  return {
    add(points: Member[]) {
      if (spill) return spill.append(points);
      const take = Math.min(points.length, VECTOR_BATCH_SIZE - sample.length);
      for (let i = 0; i < take; i++) sample.push(points[i]);
      if (take === points.length) return;
      spill = runs(db, sample, emit);
      sample.length = 0;
      spill.append(points.slice(take));
    },
    finish() {
      if (spill) spill.finish();
      else if (sample.length) for (const group of partition(sample, true)) emit(group);
    }
  };
}
