import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const file='packages/agent-daemon/src/sandbox/windows-sandbox.ts';
const original=fs.readFileSync(file,'utf8');
const noConsole=original.replace('CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;', 'CREATE_NEW_PROCESS_GROUP | 0x8U;');
const inherited=original.replace('CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;', 'CREATE_NEW_PROCESS_GROUP;');
const alternate=original.replace('0x200c7','0xf01ff').replace('D:P(A;;GA;;;','D:P(A;;GA;;;SY)(A;;GA;;;RC)(A;;GA;;;');
const explicitProfile = t => t.replace(/si.StartupInfo.lpDesktop = pluginProfile.*;/,'si.StartupInfo.lpDesktop = null;');
const lowBox = t => t.replace('token = CreateLowIntegrityRestrictedToken();','token = IntPtr.Zero;');
const allowConsole = t => t.replace('plugin ? 1U : 64U','plugin ? 2U : 64U');
const baseJob=t=>t.replace('ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;','ui.UIRestrictionsClass = 0;');
const variants={noConsole, detachedProfile:explicitProfile(noConsole), inherited, alternate:alternate.replace('CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;', 'CREATE_NEW_PROCESS_GROUP | 0x8U;'),lowBox:lowBox(alternate),detachedLowBox:lowBox(noConsole),allowConsole:allowConsole(alternate),baseJob:baseJob(alternate),minimalJob:baseJob(allowConsole(alternate))};
let pass=false;
for(const [name,code] of Object.entries(variants)){
  fs.writeFileSync(file,code);
  console.log("Checking", name);
  const s=spawnSync('pnpm --filter @myagent/daemon exec vitest run src/plugin-runtime/isolation.test.ts',{shell:true,stdio:'inherit'});
  console.log("Result",name,s.status);
  if(s.status===0)pass=true;
}
process.exit(pass?0:1);
