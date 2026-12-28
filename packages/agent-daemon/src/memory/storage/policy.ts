import type Database from "better-sqlite3";

export type MemorySwitches = { memoryEnabled: boolean; memoryAutoGenerate: boolean; memorySemanticSearch: boolean };
export type ProjectionState = "pending" | "in_sync" | "failed";
export interface MemoryPolicyState extends MemorySwitches {
  readEpoch: number;
  saveEpoch: number;
  revision: number;
  projectionState: ProjectionState;
}

const switches = (value: MemorySwitches) => [Number(value.memoryEnabled), Number(value.memoryAutoGenerate), Number(value.memorySemanticSearch)] as const;

/** The local memory settings are device wide. The other settings stay in
 * settings.json. A stale file can restrict these permissions but cannot grant
 * them again. Only a deliberate settings change can raise a gate. */
export class MemoryPolicyStore {
  constructor(private readonly db: Database.Database) {}

  current(): MemoryPolicyState | undefined {
    const row = this.db.prepare(`SELECT enabled,auto_save,semantic_search,read_epoch AS readEpoch,save_epoch AS saveEpoch,
      revision,projection_state AS projectionState FROM memory_policy_state WHERE id=1`)
      .get() as (Omit<MemoryPolicyState, keyof MemorySwitches> & { enabled: number; auto_save: number; semantic_search: number }) | undefined;
    if (!row) return;
    const { enabled, auto_save, semantic_search, ...rest } = row;
    return { ...rest, memoryEnabled: enabled === 1, memoryAutoGenerate: auto_save === 1, memorySemanticSearch: semantic_search === 1 };
  }

  /** Initial adoption and compatibility reads never resurrect a revocation. */
  reconcile(file: MemorySwitches, invalid = false): MemoryPolicyState {
    return this.db.transaction(() => {
      const incoming = invalid ? { memoryEnabled: false, memoryAutoGenerate: false, memorySemanticSearch: false } : file;
      const current = this.current();
      if (!current) {
        this.db.prepare(`INSERT INTO memory_policy_state(id,enabled,auto_save,semantic_search,projection_state)
          VALUES(1,?,?,?,?)`).run(...switches(incoming), invalid ? "failed" : "in_sync");
      } else {
        const effective = {
          memoryEnabled: current.memoryEnabled && incoming.memoryEnabled,
          memoryAutoGenerate: current.memoryAutoGenerate && incoming.memoryAutoGenerate,
          memorySemanticSearch: current.memorySemanticSearch && incoming.memorySemanticSearch
        };
        const match = !invalid && effective.memoryEnabled === file.memoryEnabled
          && effective.memoryAutoGenerate === file.memoryAutoGenerate && effective.memorySemanticSearch === file.memorySemanticSearch;
        this.save(effective, match ? "in_sync" : "failed", current);
      }
      return this.current()!;
    }).immediate();
  }

  begin(next: MemorySwitches, expectedRevision: number) {
    return this.db.transaction(() => {
      const current = this.current();
      if (!current || current.revision !== expectedRevision) throw new Error("记忆设置已更新，请刷新后重试");
      this.save(next, "pending", current);
      return this.current()!;
    }).immediate();
  }

  projected(revision: number, state: "failed" | "in_sync") {
    this.db.prepare("UPDATE memory_policy_state SET projection_state=? WHERE id=1 AND revision=?").run(state, revision);
  }

  private save(next: MemorySwitches, projection: ProjectionState, before: MemoryPolicyState) {
    const readChanged = before.memoryEnabled !== next.memoryEnabled;
    const saveChanged = (before.memoryEnabled && before.memoryAutoGenerate) !== (next.memoryEnabled && next.memoryAutoGenerate);
    const changed = readChanged || before.memoryAutoGenerate !== next.memoryAutoGenerate
      || before.memorySemanticSearch !== next.memorySemanticSearch;
    if (!changed && projection === before.projectionState) return;
    this.db.prepare(`UPDATE memory_policy_state SET enabled=?,auto_save=?,semantic_search=?,read_epoch=read_epoch+?,
      save_epoch=save_epoch+?,revision=revision+?,projection_state=? WHERE id=1`)
      .run(...switches(next), Number(readChanged), Number(saveChanged), Number(changed), projection);
  }
}
