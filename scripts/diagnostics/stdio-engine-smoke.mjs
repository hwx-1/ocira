import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// Probe the *installed* binary, not the development server. Never forward CI tokens,
// model settings, existing databases, or raw daemon output to the subprocess/log.
function environment(home) {
  const env = { HOME: home, USERPROFILE: home, MYAGENT_HOME: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home, MYAGENT_TRANSPORT: 'stdio', TASK_QUEUE_AUTO: '0',
    GROUP_BOARD_AUTO: '0', BOT_WEBHOOK_ENABLED: '0' };
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'ProgramData']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function launch(binary, args, home) {
  const child = spawn(binary, args, { cwd: home, windowsHide: true, env: environment(home) });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let tail = '', failure;
  const startup = new Set();
  const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderr.on('line', line => {
    if (line.length > 512 || !line.startsWith('OCIRA_STARTUP ')) return;
    let record;
    try { record = JSON.parse(line.slice('OCIRA_STARTUP '.length)); } catch { return; }
    if (!['backup.directory_create', 'backup.settings_copy', 'backup.manifest', 'startup.recovery', 'startup.ready'].includes(record?.stage)
      || !['ok', 'failed'].includes(record.phase) || !['daemon', 'fs', 'icacls', 'chmod'].includes(record.tool)) return;
    startup.add([record.stage, record.tool, record.phase].join(':'));
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    // Only allow stable error codes into CI logs. Handle a marker split over two chunks.
    tail += chunk;
    const lock = tail.match(/\b(ENGINE_LOCKED|ENGINE_LOCK_UNAVAILABLE)\b/)?.[1];
    failure = lock ?? failure ?? tail.match(/\b(EACCES|EPERM|ENOENT|ENOSPC|SQLITE_[A-Z_]+)\b/)?.[1];
    tail = tail.slice(-80);
  });
  child.stdin.on('error', error => { failure ??= error.code; });
  child.on('error', error => { failure ??= error.code ?? 'spawn'; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  function diagnostic(stage, reason) {
    return new Error(`${stage}: ${reason} (code=${child.exitCode ?? child.signalCode ?? 'none'}, reason=${failure ?? 'unknown'})`);
  }
  async function bounded(stage, work, ms) {
    let timer;
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => reject(diagnostic(stage, `timeout after ${ms}ms`)), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  return {
    async ping(id, stage, ms) {
      const started = Date.now();
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'system.ping', params: {} }) + '\n');
      async function response() {
        for (;;) {
          const { done, value } = await lines.next();
          if (done) { await closed; throw diagnostic(stage, 'exited before system.ping'); }
          let frame;
          try { frame = JSON.parse(value); } catch { throw diagnostic(stage, 'invalid JSON'); }
          if (frame?.method === 'daemon.event' && frame.id == null) continue;
          if (frame?.jsonrpc !== '2.0' || frame.id !== id || frame.error || frame.result?.status !== 'alive') {
            throw diagnostic(stage, 'invalid system.ping reply');
          }
          for (const file of ['engine.lock', 'daemon.pid']) {
            const pid = await readFile(path.join(home, file), 'utf8').catch(() => '');
            if (pid.trim() !== String(child.pid)) throw diagnostic(stage, `wrong or missing ${file}`);
          }
          return Date.now() - started;
        }
      }
      return bounded(stage, response(), ms);
    },
    async expectBackupStop(ms) {
      const { code } = await bounded('backup-stop', closed, ms);
      if (code !== 73 || !startup.has('backup.directory_create:fs:failed') || startup.has('startup.ready:daemon:ok')) {
        throw diagnostic('backup-stop', 'expected redacted failure before readiness');
      }
    },
    checkRecovered() {
      const command = process.platform === 'win32' ? 'icacls' : 'chmod';
      for (const key of ['backup.settings_copy:' + command + ':ok', 'backup.manifest:' + command + ':ok',
        'startup.recovery:daemon:ok', 'startup.ready:daemon:ok']) {
        if (!startup.has(key)) throw diagnostic('backup-retry', 'missing stage ' + key);
      }
    },
    async expectLocked(ms) {
      const { code } = await bounded('occupied', closed, ms);
      if (code !== 1 || failure !== 'ENGINE_LOCKED') throw diagnostic('occupied', 'expected ENGINE_LOCKED');
    },
    async stop(ms) {
      child.stdin.end();
      const { code } = await bounded('EOF', closed, ms);
      if (code !== 0) throw diagnostic('EOF', 'unexpected exit');
      for (const file of ['engine.lock', 'daemon.pid']) {
        if (existsSync(path.join(home, file))) throw diagnostic('EOF', `stale ${file}`);
      }
    },
    async dispose() {
      if (child.pid && child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      await bounded('cleanup', closed, 5000);
    },
  };
}

export async function smokeEngine(binary, { args = [], readyMs = 25_000, closeMs = 5000 } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'Ocira 引擎 '));
  try {
    const first = launch(binary, args, home);
    let coldMs, retainedMs;
    try {
      coldMs = await first.ping(1, 'cold start', readyMs);
      const other = launch(binary, args, home);
      try { await other.expectLocked(readyMs); } finally { await other.dispose(); }
      retainedMs = await first.ping(2, 'lock owner', readyMs);
      await first.stop(closeMs);
    } finally { await first.dispose(); }
    const next = launch(binary, args, home);
    try {
      const restartMs = await next.ping(1, 'restart', readyMs);
      await next.stop(closeMs);
      return { coldMs, retainedMs, restartMs };
    } finally { await next.dispose(); }
  } finally { await rm(home, { force: true, recursive: true, maxRetries: 3 }); }
}

// Exercise an actual failure in the installed program with no production
// fault-injection switch. Only the scratch profile contains this obstacle.
export async function smokeBackupRecovery(binary, { args = [], readyMs = 25_000, closeMs = 5000 } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'Ocira 迁移 '));
  const settings = path.join(home, 'settings.json'), backups = path.join(home, 'backups');
  const config = JSON.stringify({ approval: { policy: 'always' } });
  try {
    await writeFile(settings, config, { flag: 'wx' });
    await writeFile(backups, 'controlled-obstacle', { flag: 'wx' });
    const failed = launch(binary, args, home);
    try { await failed.expectBackupStop(readyMs); } finally { await failed.dispose(); }
    if (existsSync(path.join(home, 'engine.lock')) || existsSync(path.join(home, 'daemon.pid'))
        || await readFile(backups, 'utf8') !== 'controlled-obstacle'
        || await readFile(settings, 'utf8') !== config) throw new Error('backup-stop: input or lock changed');
    await unlink(backups);
    const retry = launch(binary, args, home);
    try {
      const retryMs = await retry.ping(1, 'backup-retry', readyMs);
      await retry.stop(closeMs);
      retry.checkRecovered();
      const dirs = (await readdir(backups)).filter(name => name.startsWith('plugin-kernel-'));
      if (dirs.length !== 1 || !existsSync(path.join(backups, dirs[0], 'backup.json'))
          || await readFile(path.join(backups, dirs[0], 'settings.json'), 'utf8') !== config) {
        throw new Error('backup-retry: expected exactly one completed backup with original settings');
      }
      return { retryMs };
    } finally { await retry.dispose(); }
  } finally { await rm(home, { force: true, recursive: true, maxRetries: 3 }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Provide the path to the installed agent-daemon binary');
  const binary = path.resolve(process.argv[2]);
  console.log('PASS installed engine: system.ping, contention, EOF, restart', await smokeEngine(binary));
  console.log('PASS installed engine: failed migration, settings protection and retry', await smokeBackupRecovery(binary));
}
