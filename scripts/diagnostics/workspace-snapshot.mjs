import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const runner=pathToFileURL(resolve('packages/agent-daemon/src/orchestrator/workspace-evidence.ts')).href;
registerHooks({resolve(specifier,c,next){if(specifier==='./prompt-intent.js'&&c.parentURL===runner)return next('./prompt-intent.ts',c);return next(specifier,c);}});
const {snapshotWorkspace}=await import(runner);
const tmp=mkdtempSync(join(tmpdir(),'ocira-real-workspace-'));
try{
  execFileSync('git',['clone','-q','--no-hardlinks','--local','.',tmp]);
  console.log('clone',execFileSync('git',['-C',tmp,'rev-parse','HEAD'],{encoding:'utf8'}));
  let observations=[],digest;
  for(let i=0;i<5;i++){
    const now=performance.now();
    const result=await snapshotWorkspace([tmp]);
    if(!result.ok) throw Error(result.reason);
    observations.push(Math.round(performance.now()-now));
    digest??=result.digest;
    assert.equal(digest,result.digest);console.log('files',result.fileCount,'ms', observations.at(-1));
  }
  console.log('median',observations.sort((a,b)=>a-b)[2]);
}finally{rmSync(tmp,{recursive:true,force:true})}
