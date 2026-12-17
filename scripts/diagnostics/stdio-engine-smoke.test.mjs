import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smokeEngine, smokeBackupRecovery } from './stdio-engine-smoke.mjs';

// A real pipe and child process exercise shutdown, partial responses and diagnostics on all hosts.
const fixture = String.raw`
  const fs = require('node:fs');
  const scenario = process.argv[1];
  if (process.env.MYAGENT_TRANSPORT !== 'stdio' || process.env.MYAGENT_HOME !== process.env.HOME ||
      process.env.BOT_WEBHOOK_ENABLED !== '0' || process.env.OCIRA_TEST_SECRET) process.exit(44);
  console.error('PRIVATE_STDIN_DATA');
  if (scenario === 'exit') process.exit(37);
  if (scenario === 'timeout') setInterval(() => {}, 1000);
  if (fs.existsSync('engine.lock') && scenario !== 'wrong-lock') {
    console.error(scenario === 'unavailable' ? 'ENGINE_LOCK_UNAVAILABLE' : 'ENGINE_LOCKED');
    process.exit(1);
  }
  fs.writeFileSync('engine.lock', String(process.pid));
  fs.writeFileSync('daemon.pid', String(process.pid));
  process.stdin.on('data', chunk => {
    if (scenario === 'timeout') return;
    const { id, method } = JSON.parse(chunk.toString());
    if (method !== 'system.ping') process.exit(45);
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'daemon.event', params: {} }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { status: scenario === 'bad' ? 'down' : 'alive' } }));
  });
  process.stdin.on('end', () => {
    if (scenario !== 'stale') fs.unlinkSync('engine.lock');
    fs.unlinkSync('daemon.pid');
  });
`;
const run = (scenario, readyMs = 5000) => smokeEngine(process.execPath, {
  args: ['--input-type=commonjs', '-e', fixture, scenario], readyMs,
});
test('checks live owner, occupied lock, clean EOF and restart in disposable home', async () => {
  process.env.OCIRA_TEST_SECRET = 'must not be forwarded';
  try {
    assert.deepEqual(Object.keys(await run('normal')), ['coldMs', 'retainedMs', 'restartMs']);
  } finally { delete process.env.OCIRA_TEST_SECRET; }
});
for (const [scenario, pattern] of [
  ['exit', /cold start: exited before system.ping .*code=37/],
  ['bad', /invalid system.ping reply/],
  ['stale', /EOF: stale engine.lock/],
  ['timeout', /cold start: timeout/],
  ['wrong-lock', /occupied: timeout/],
  ['unavailable', /occupied: expected ENGINE_LOCKED .*reason=ENGINE_LOCK_UNAVAILABLE/],
]) {
  test('rejects ' + scenario + ' without raw stderr', async () => {
    await assert.rejects(run(scenario, scenario === 'timeout' ? 200 : scenario === 'wrong-lock' ? 1500 : 5000),
      error => pattern.test(error.message) && !error.message.includes('PRIVATE_STDIN_DATA'));
  });
}
test('distinguishes a missing executable from a timeout', async () => {
  await assert.rejects(smokeEngine('ocira-nonexistent-test-binary'), /ENOENT/);
});

test('a generic startup error or missing diagnostic is not proof of a safe migration stop', async () => {
  for (const status of [1, 73]) {
    await assert.rejects(smokeBackupRecovery(process.execPath, {
      args: ['-e', 'console.error("PRIVATE_PROFILE"); process.exit(' + status + ')'], readyMs: 5000,
    }), error => /backup-stop: expected redacted failure/.test(error.message) && !error.message.includes('PRIVATE_PROFILE'));
  }
});
