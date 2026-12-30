import type Database from 'better-sqlite3';
import { canTransitionOpState, isTerminalOpState, type OpState } from '@myagent/protocol-sdk';
import type { OperationJournal, GitOperationRecord, GitOperationTargetRecord } from './operation-journal.js';
import { check } from './collab-scan.js';

const select = `SELECT id,plan_id planId,repo_id repoId,action,plan_fingerprint planFingerprint,
 request_json requestJson,state,approval_id approvalId,origin,task_id taskId,result_json resultJson,
 created_at createdAt,updated_at updatedAt,finished_at finishedAt FROM git_operations`;
export class SqliteJournal implements OperationJournal {
 constructor(private db:Database.Database){}
 findById(id:string){return this.db.prepare(`${select} WHERE id=?`).get(id) as GitOperationRecord|undefined;}
 findByPlanId(id:string){return this.db.prepare(`${select} WHERE plan_id=?`).get(id) as GitOperationRecord|undefined;}
 insert(r:GitOperationRecord){
   this.db.prepare(`INSERT INTO git_operations VALUES (@id,@planId,@repoId,@action,@planFingerprint,@requestJson,@state,@approvalId,@origin,@taskId,@resultJson,@createdAt,@updatedAt,@finishedAt)`).run(r);
 }
 updateState(id:string,state:OpState,patch:Parameters<OperationJournal['updateState']>[2]={}){
   const old=this.findById(id), now=patch.now??Date.now();
   check(old && canTransitionOpState(old.state,state),'OPERATION_STATE_INVALID');
   check(this.db.prepare(`UPDATE git_operations SET state=?,updated_at=?,finished_at=?,result_json=?,approval_id=? WHERE id=? AND state=?`).run(state,now,patch.finishedAt??(isTerminalOpState(state)?now:null),patch.resultJson??old.resultJson,patch.approvalId??old.approvalId,id,old.state).changes,'OPERATION_STATE_INVALID');
 }
 listTargets(id:string){return this.db.prepare(`SELECT operation_id operationId,target_key targetKey,worktree_path worktreePath,branch,status,before_sha beforeSha,after_sha afterSha,error_code errorCode,error_message errorMessage,result_json resultJson,updated_at updatedAt FROM git_operation_targets WHERE operation_id=? ORDER BY rowid`).all(id) as GitOperationTargetRecord[];}
 upsertTarget(t:GitOperationTargetRecord){
   this.db.prepare(`INSERT OR REPLACE INTO git_operation_targets VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(t.operationId,t.targetKey,t.worktreePath??null,t.branch??null,t.status,t.beforeSha??null,t.afterSha??null,t.errorCode??null,t.errorMessage??null,t.resultJson??null,t.updatedAt);
 }
}
