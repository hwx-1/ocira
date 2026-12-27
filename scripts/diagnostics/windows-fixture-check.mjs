import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const file='packages/agent-daemon/src/sandbox/windows-sandbox.ts';
const original=fs.readFileSync(file,'utf8');
const variants={
  private:original,
  restricted:original.replace('0x200c7','0xf01ff').replace('D:P(A;;GA;;;','D:P(A;;GA;;;SY)(A;;GA;;;RC)(A;;GA;;;'),
  perPlugin:original.replace('0x200c7','0xf01ff').replace('0x20327','0xf037f').replace('D:P(A;;GA;;;','D:P(A;;GA;;;SY)(A;;GA;;;RC)(A;;GA;;;'),
};
for (const [name,code] of Object.entries({...variants,systemDesktop:variants.restricted.replace('si.StartupInfo.lpDesktop = pluginProfile','si.StartupInfo.lpDesktop = pluginProfile')})){
  const text=name==="systemDesktop"?code.replace(/si.StartupInfo.lpDesktop = pluginProfile.*;/,'si.StartupInfo.lpDesktop = null;'):code;
  fs.writeFileSync(file,text);
  console.log("Checking", name);
  const s=spawnSync('pnpm --filter @myagent/daemon exec vitest run src/plugin-runtime/isolation.test.ts',{shell:true,stdio:'inherit'});
  console.log("Result",name,s.status);
  if(s.status===0)process.exit(0);
}
process.exit(1);
