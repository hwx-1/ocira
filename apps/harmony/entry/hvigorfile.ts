import { hapTasks } from '@ohos/hvigor-ohos-plugin';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

for (const asset of ['index.html', 'app.js', 'app.css']) {
  if (!existsSync(join(__dirname, 'src/main/resources/rawfile/web', asset))) {
    throw new Error('Missing bundled mobile UI. Run "cd apps/harmony/web && npm ci && npm run build" first.');
  }
}
export default { system: hapTasks, plugins: [] };
