import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const file='packages/agent-daemon/src/sandbox/windows-sandbox.ts';
const original=fs.readFileSync(file,'utf8');
const privateUI=original.replace('0x200c7','0xf01ff').replace('D:P(A;;GA;;;','D:P(A;;GA;;;SY)(A;;GA;;;RC)(A;;GA;;;');
const containerOnly=privateUI.replace('DISABLE_MAX_PRIVILEGE | LUA_TOKEN,','DISABLE_MAX_PRIVILEGE,');
const standardJob=privateUI.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;', 'ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL & ~0x40U;');
const noHandles=privateUI.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;', 'ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL & ~0x01U;');
const privateSid=privateUI.replace('D:P(A;;GA;;;SY)', 'D:P(A;;GA;;;SY)(A;;" + rights + ";;;AC)');
let pass=false;
for(const [name,code] of Object.entries({containerOnly,standardJob,noHandles,privateSid,privateJob:privateUI.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;', 'ui.UIRestrictionsClass = 0x3e;'),noLuaJob:containerOnly.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;', 'ui.UIRestrictionsClass = 0x3e;'),privateSidJob:privateSid.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;', 'ui.UIRestrictionsClass = 0x3e;')})){
  fs.writeFileSync(file,code);
  console.log("Checking", name);
  const s=spawnSync('pnpm --filter @myagent/daemon exec vitest run src/plugin-runtime/isolation.test.ts',{shell:true,stdio:'inherit'});
  console.log("Result",name,s.status);
  if(s.status===0)pass=true;
}
process.exit(pass?0:1);
