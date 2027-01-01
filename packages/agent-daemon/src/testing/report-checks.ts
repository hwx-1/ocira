import fs from "node:fs";
import path from "node:path";
import { WorkspaceChecks } from "../orchestrator/workspace-checks.js";

/** The six observations from a report delivery, including the actual content
 * change between the first and second standalone checks. With `finish=false`
 * the format-then-check chain fails on the final bytes, leaving an unverified
 * draft whose earlier failure must not be discharged. */
export async function reportChecks(cwd: string, name: string, finish = true) {
  const ledger = new WorkspaceChecks([cwd]);
  const local = "./node_modules/.bin/prettier";
  fs.mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
  fs.writeFileSync(path.join(cwd, local), "fixture", { mode: 0o755 });
  const run = (command: string, exitCode = 0) =>
    ledger.observe("pty.execCommand", { command }, async () => ({ exitCode }));
  await run("pnpm prettier --check " + name, 1);
  await ledger.observe("pty.execCommand", { command: local + " --write " + name + " && " + local + " --check " + name },
    async () => {
      fs.writeFileSync(path.join(cwd, name), "verified report\n");
      return { exitCode: finish ? 0 : 1 };
    });
  await run("pnpm repo:check");
  await run("pnpm format:check");
  if (finish) await run(local + " --check " + name);
  await run("pnpm typecheck");
  return ledger.verify();
}
