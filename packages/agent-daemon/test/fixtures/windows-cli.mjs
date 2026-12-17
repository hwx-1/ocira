// Windows does not execute a #!/usr/bin/env node test file. Supply its interpreter
// only for this fixture. All process creation and stdio still use the Node builtins.
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const fixture = process.env.OCIRA_CLI_FIXTURE;
delete process.env.OCIRA_CLI_FIXTURE;
delete process.env.NODE_OPTIONS;
if (!fixture || process.platform !== "win32") throw new Error("Windows CLI fixture was not configured");
for (const method of ["spawn", "execFile"]) {
  const original = childProcess[method];
  childProcess[method] = (file, args, ...rest) =>
    file === fixture && existsSync(file)
      ? original(process.execPath, [fixture, ...args], ...rest)
      : original(file, args, ...rest);
}
syncBuiltinESMExports();
