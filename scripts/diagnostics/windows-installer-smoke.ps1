# The installer is per-machine. Never run unattended on a developer or self-hosted PC.
#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a disposable GitHub-hosted Windows runner'
}
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if ($env:TAURI_ARTIFACT_PATHS) {
  $installers = @((ConvertFrom-Json $env:TAURI_ARTIFACT_PATHS) | Where-Object { $_ -like '*-setup.exe' })
} else {
  $installers = @(Get-ChildItem "$repo/apps/desktop/src-tauri/target/release/bundle/nsis" -File -Filter '*-setup.exe' |
    Select-Object -ExpandProperty FullName)
}
if ($installers.Count -ne 1) { throw "Expected one NSIS installer, found $($installers.Count)" }
$installer = (Get-Item -LiteralPath $installers[0]).FullName
$root = Join-Path $env:RUNNER_TEMP ("Ocira 验证 " + [guid]::NewGuid().ToString('N'))
$install = Join-Path $root '程序'
$profileDir = Join-Path $root 'profile'
$state = Join-Path $profileDir '.myagent'
$daemon = Join-Path $install 'agent-daemon.exe'
$pluginNode = Join-Path $install 'ocira-plugin-node.exe'
$uninstaller = Join-Path $install 'uninstall.exe'

function Invoke-Setup([string]$File, [string]$Options, [string]$Stage) {
  $proc = Start-Process -FilePath $File -ArgumentList $Options -PassThru
  if (-not $proc.WaitForExit(120000)) {
    $proc.Kill($true)
    throw "${Stage}: timeout after 120s"
  }
  if ($proc.ExitCode -ne 0) { throw "${Stage}: exit code $($proc.ExitCode)" }
}

function Wait-Engine([System.Diagnostics.Process]$Desktop, [int]$Previous = 0) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $candidate = $null
  $stage = 'waiting for installed agent-daemon child'
  while ($timer.Elapsed.TotalSeconds -lt 40) {
    if ($Desktop.HasExited) { throw "Desktop exited early: $($Desktop.ExitCode)" }
    $owned = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($Desktop.Id) AND Name='agent-daemon.exe'" |
      Where-Object { $_.ExecutablePath -eq $daemon -and $_.ProcessId -ne $Previous })
    if ($owned.Count -gt 1) { throw 'More than one installed engine is active' }
    if ($owned.Count -eq 1) {
      $engineId = $owned[0].ProcessId
      $stage = 'waiting for engine.lock and daemon.pid'
      $lock = Get-Content -LiteralPath "$state/engine.lock" -Raw -ErrorAction SilentlyContinue
      $ready = Get-Content -LiteralPath "$state/daemon.pid" -Raw -ErrorAction SilentlyContinue
      if ($lock -eq "$engineId" -and $ready -eq "$engineId") {
        $stage = 'checking host responsiveness and stable engine PID'
        if (-not $candidate) {
          $candidate = Get-Process -Id $engineId
          $since = $timer.ElapsedMilliseconds
        }
        $Desktop.Refresh()
        if ($Desktop.MainWindowHandle -ne 0 -and $Desktop.Responding -and ($timer.ElapsedMilliseconds - $since) -ge 3000) {
          if ($candidate.HasExited -or $candidate.Id -ne $engineId) { throw 'Engine changed during stability check' }
          Write-Host "PASS desktop: responsive window, installed engine stable in $($timer.ElapsedMilliseconds)ms"
          return $candidate
        }
      }
    }
    if ($candidate -and $candidate.HasExited) { throw "Engine exited during stability check: $($candidate.ExitCode)" }
    Start-Sleep -Milliseconds 300
  }
  throw "Desktop timeout after 40s: $stage (previous engine PID: $Previous)"
}

$desktop = $null
try {
  New-Item -ItemType Directory -Path $state | Out-Null
  # NSIS /D= must be the final argument, unquoted even when the path contains spaces.
  Invoke-Setup $installer "/S /NS /D=$install" 'install'
  foreach ($file in @($daemon, $pluginNode, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing installed binary: $(Split-Path $file -Leaf)" }
  }
  $apps = @(Get-ChildItem -LiteralPath $install -File -Filter '*.exe' |
    Where-Object { $_.FullName -notin @($daemon, $pluginNode, $uninstaller) })
  if ($apps.Count -ne 1) { throw "Expected one installed desktop executable, found $($apps.Count)" }
  $expected = Get-FileHash "$repo/apps/desktop/src-tauri/binaries/agent-daemon-x86_64-pc-windows-msvc.exe"
  if ((Get-FileHash -LiteralPath $daemon).Hash -ne $expected.Hash) { throw 'Installed engine differs from build' }
  Write-Host "PASS installed engine SHA256: $($expected.Hash)"
  if (-not (Test-Path -LiteralPath "$install/binaries/Node-LICENSE.txt" -PathType Leaf)) { throw 'Missing Node license' }
  $expectedNode = Get-FileHash "$repo/apps/desktop/src-tauri/binaries/ocira-plugin-node-x86_64-pc-windows-msvc.exe"
  if ((Get-FileHash -LiteralPath $pluginNode).Hash -ne $expectedNode.Hash) { throw 'Installed plugin runtime differs from build' }
  & node "$PSScriptRoot/stdio-plugin-zip.mjs" $daemon
  if ($LASTEXITCODE -ne 0) { throw 'Installed plugin runtime failed' }
  & node "$PSScriptRoot/stdio-engine-smoke.mjs" $daemon
  if ($LASTEXITCODE -ne 0) { throw 'Installed stdio smoke failed' }

  $start = [Diagnostics.ProcessStartInfo]::new($apps[0].FullName)
  $start.UseShellExecute = $false
  $start.WorkingDirectory = $profileDir
  $start.Environment.Clear()
  # Keep the runner's real Windows profile for native Known Folder resolution.
  # Redirect only the application/sidecar state, WebView2 data, and temporary files.
  foreach ($key in @(
    'PATH','SystemRoot','ComSpec','PATHEXT','WINDIR','ProgramData','ProgramFiles','ProgramFiles(x86)',
    'ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)','CommonProgramW6432',
    'SystemDrive','USERDOMAIN','USERNAME','USERPROFILE','APPDATA','LOCALAPPDATA',
    'HOMEDRIVE','HOMEPATH','PUBLIC','ALLUSERSPROFILE','COMPUTERNAME','OS',
    'PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS'
  )) {
    $value = [Environment]::GetEnvironmentVariable($key)
    if ($value) { $start.Environment[$key] = $value }
  }
  foreach ($key in 'HOME','TEMP','TMP') { $start.Environment[$key] = $profileDir }
  foreach ($key in 'BOT_WEBHOOK_ENABLED','TASK_QUEUE_AUTO','GROUP_BOARD_AUTO') { $start.Environment[$key] = '0' }
  $start.Environment['MYAGENT_HOME'] = $state
  $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $root 'WebView2'
  $desktop = [Diagnostics.Process]::Start($start)
  $engine = Wait-Engine $desktop
  # Only terminate the child verified by parent, path and both PID files, never a process by name.
  if ($engine.Path -ne $daemon -or $engine.HasExited) { throw 'Refusing to stop unverified process' }
  $engine.Kill()
  if (-not $engine.WaitForExit(5000)) { throw 'Injected exit did not complete' }
  $replacement = Wait-Engine $desktop $engine.Id
  Write-Host "PASS desktop recovered: engine $($engine.Id) -> $($replacement.Id)"
} finally {
  if ($desktop -and -not $desktop.HasExited) {
    $desktop.Kill($true)
    if (-not $desktop.WaitForExit(10000)) { throw 'Desktop cleanup timed out' }
  }
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    Invoke-Setup $uninstaller '/S' 'uninstall'
    # NSIS can finish asynchronously from a temporary executable.
    for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $daemon); $i++) { Start-Sleep -Milliseconds 250 }
    if (Test-Path -LiteralPath $daemon) { throw 'Uninstall left the installed sidecar behind' }
  }
  # All remaining test state is on the disposable VM, never uploaded.
}
