import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Inspect the actual file permissions using a separate Windows API from the writer. */
export function assertPrivatePaths(files: string[], directories: string[] = []) {
  for (const target of files) assert.ok(fs.lstatSync(target).isFile(), target);
  for (const target of directories) assert.ok(fs.lstatSync(target).isDirectory(), target);
  if (process.platform !== "win32") {
    for (const file of files) assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
    for (const dir of directories) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    return;
  }

  const executable = path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const verify = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($item in (ConvertFrom-Json -InputObject $env:OCIRA_TEST_PATHS)) {
      $folder = [System.IO.Directory]::Exists($item)
      $acl = if ($folder) { [System.IO.Directory]::GetAccessControl($item) } else { [System.IO.File]::GetAccessControl($item) }
      $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
      if ($rules.Count -ne 1 -or !$rules[0].IdentityReference.Equals($sid) -or
          $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') {
        throw ('Expected a single private grant on ' + $item)
      }
      if ($folder) {
        if (!$acl.AreAccessRulesProtected -or $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit') {
          throw ('Expected a private directory with inheritable permissions on ' + $item)
        }
      }
    }
    Write-Output 'verified'
  `;
  const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", verify], {
    encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: "pipe",
    env: { ...process.env, OCIRA_TEST_PATHS: JSON.stringify([...files, ...directories]) }
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(result.stdout.trim(), "verified");
}
