import fs from 'node:fs';
import path from 'node:path';
import type { CollabStatusResult, GitBranchView, GitCollabErrorCode, GitPlanFile, GitWorktreeView } from '@myagent/protocol-sdk';
import { RepoRelativePathSchema } from '@myagent/protocol-sdk';
import { identifyRepository, resolveIsolation, sha256Hex, type RepoIdentityOptions } from './repository.js';
import { discoverWorktrees } from './worktrees.js';
import { runGit } from './exec.js';
import { GitCollabError } from './errors.js';
import { buildTaskBranchMap, type TaskBranchRow } from './task-branch-map.js';
import { assertPathsInsideWorktree } from './path-guard.js';
import { canonicalJson } from './operation-journal.js';

export function check(ok: unknown, code: GitCollabErrorCode, message: string = code): asserts ok {
  if (!ok) throw new GitCollabError(code, message);
}
export const digest = (data: unknown) => sha256Hex(canonicalJson(data));
export const head = (branch: string) => `refs/heads/${branch}`;
export const raw = (cwd: string, ...args: string[]) => runGit(cwd,args,{raw:true,env:{GIT_OPTIONAL_LOCKS:'0'}});
export interface Scope extends RepoIdentityOptions {
  registeredProjects: string[];
  tasks?: TaskBranchRow[];
  permits?: (path: string) => boolean;
}
export function authorize(cwd: string, scope: Scope) {
  check(path.isAbsolute(cwd) && fs.existsSync(cwd),'PROJECT_OUT_OF_SCOPE');
  const real = fs.realpathSync(cwd);
  check(scope.permits?.(real) !== false && scope.registeredProjects.some(root => {
    if (!fs.existsSync(root)) return false;
    const rel = path.relative(fs.realpathSync(root),real);
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
  }), 'PROJECT_OUT_OF_SCOPE');
}
export function scan(cwd: string, scope: Scope): CollabStatusResult {
  authorize(cwd,scope);
  const repo = identifyRepository(cwd,scope);
  repo.protectedBranches=[...new Set([...repo.protectedBranches,'main','master'])];
  authorize(repo.commonDir,scope);
  const tasks = buildTaskBranchMap(scope.tasks ?? []);
  const {worktrees,truncated} = discoverWorktrees(cwd,{...repo,permits:scope.permits,taskByWorktree:tasks.byWorktree});
  const lines = raw(cwd,'for-each-ref','--format=%(refname)%09%(objectname)%09%(upstream)%09%(symref)','refs/heads','refs/remotes').split('\n');
  const refs = new Map<string,string>();
  const branches: GitBranchView[] = [];
  for (const line of lines.filter(Boolean)) {
    const [ref,sha,upstream,sym] = line.split('\t');
    if (sym || ref.startsWith('refs/heads/orica/integ/')) continue;
    refs.set(ref,sha);
    const name = ref.replace(/^refs\/heads\//,'');
    branches.push({name,sha,upstream:upstream || null,ahead:null,behind:null,protected:repo.protectedBranches.includes(name),worktrees:worktrees.filter(w=>w.branch===name).map(w=>w.worktreePath)});
  }
  const base = [...repo.protectedBranches,"main","master"].find(b=>refs.has(head(b)));
  for (const b of branches) {
    const up = b.upstream && refs.get(b.upstream);
    if (up) [b.ahead,b.behind] = runGit(cwd,['rev-list','--left-right','--count',`${b.sha}...${up}`]).split(/\s+/).map(Number);
    const count = base ? Number(runGit(cwd,['rev-list','--count',`${refs.get(head(base))}..${b.sha}`])) : null;
    if (base) b.mergedInto = {[base]: count===0};
    for (const w of worktrees.filter(w=>w.branch===b.name)) {
      w.upstream=b.upstream;
      Object.assign(w.counts,{committed:count,unpushed:b.ahead,behind:b.behind});
      b.taskId=w.taskId;
    }
  }
  let pendingTracked=0, conflicts=0;
  for (const w of worktrees) {

    w.isolated=repo.isolated || !!resolveIsolation(w.worktreePath,{...scope,registeredProjects:undefined});
    w.busy=tasks.entries.some(t=>t.worktreePath===w.worktreePath && t.blocksManualWrite);
    conflicts+=w.counts.conflict;
    if(w.access==='ok' && !w.bare && !w.stale) {
      try {pendingTracked+=status(w.worktreePath).filter(s=>!s.startsWith('??')).length;} catch {w.stale=true;}
    }
  }
  return {repo,worktrees,branches,checkedAt:Date.now(),truncated,summary:{worktrees:worktrees.length,branches:branches.length,pendingTracked,conflicts,unpushedBranches:branches.filter(b=>b.ahead).length,inaccessible:worktrees.filter(w=>w.access!=='ok'||w.stale).length}};
}
export function writable(w: GitWorktreeView) {
  check(!w.isolated,'ISOLATED_REPO');
  check(w.access==='ok' && !w.stale && !w.bare && w.branch && !w.detached,'WORKTREE_INACCESSIBLE');
  check(!w.locked && !w.busy,'TARGET_BUSY');
  check(!w.counts.conflict,'CONFLICT_PRESENT');
  check(!w.mergeInProgress,'MERGE_IN_PROGRESS');
  const dir=runGit(w.worktreePath,['rev-parse','--absolute-git-dir']);
  check(!['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer'].some(p=>fs.existsSync(path.join(dir,p))),'MERGE_IN_PROGRESS');
  check(runGit(w.worktreePath,['symbolic-ref','HEAD'])===head(w.branch) && runGit(w.worktreePath,['rev-parse','HEAD'])===w.headSha,'PLAN_STALE');
}
export const sensitive = (name:string) => /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.git-credentials|id_(?:rsa|ed25519|ecdsa).*|(?:credentials?|secrets?|service-account)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks))(?:\/|$)/i.test(name);
// Linked worktrees may expose dependency symlinks as untracked files.
export const dependencyPath = (row: string) => row.startsWith('?? ') && /(?:^|\/)node_modules(?:\/|$)/.test(row.slice(3));
export const status = (cwd:string) => raw(cwd,'status','--porcelain=v1','--no-renames','-z','-uall','--ignore-submodules=none').split('\0').filter(Boolean);
export const indexDigest = (cwd:string) => sha256Hex(raw(cwd,'ls-files','--stage','-z'));
export function snapshot(cwd:string,include:boolean) {
  const files:GitPlanFile[]=[];
  const excluded:string[]=[];
  // Cap the argv of each hash-object process. One process per file used to
  // block the daemon for several seconds even on a small generated directory.
  const content:string[]=[];
  let names:string[]=[], bytes=0;
  function flush() {
    if (!names.length) return;
    const hashes=runGit(cwd,['hash-object','--no-filters','--',...names]).split('\n');
    check(hashes.length===names.length,'PLAN_STALE');
    content.push(...hashes);
    names=[];bytes=0;
  }
  const rows=status(cwd);
  for(const row of rows) {
    const name=row.slice(3);
    check(!/^(?:DD|AU|UD|UA|DU|AA|UU)/.test(row),'CONFLICT_PRESENT');
    if(dependencyPath(row)||sensitive(name)||!RepoRelativePathSchema.safeParse(name).success||name.includes('\ufffd')) {excluded.push(name);continue;}
    const group=row.startsWith('??')?'untracked':row[0]===' '?'modified':'staged';
    const selected=include||group!=='untracked';
    if(selected) {
      assertPathsInsideWorktree(cwd,[name]);
      const file=path.join(cwd,name);
      const stat=fs.lstatSync(file,{throwIfNoEntry:false});
      if(stat && !stat.isFile()){excluded.push(name);continue;}
      if (stat) {
        const length=Buffer.byteLength(name)+1;
        if (names.length>=256 || bytes+length>48000) flush();
        names.push(name);
        bytes+=length;
        content.push(name, String(stat.mode));
      } else content.push(name,'deleted');
    }
    files.push({path:name,group,selected});
  }
  flush();
  if (files.some(f => f.group !== 'untracked')) {
    const tracked = new Map(files.filter(f => f.group !== 'untracked').map(f=>[f.path,f]));
    const stats = raw(cwd,'diff','--no-ext-diff','--no-textconv','--no-renames','--numstat','-z','HEAD','--');
    for (const row of stats.split('\0')) {
      const match=/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      const file=match && tracked.get(match[3]);
      if (!match || !file) continue;
      if (match[1]==='-' || match[2]==='-') file.binary=true;
      else {file.additions=Number(match[1]);file.deletions=Number(match[2]);}
    }
  }
  return {files,excluded,statusDigest:digest([rows,content]),indexDigest:indexDigest(cwd)};
}
