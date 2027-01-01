import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

test('socket rejects occupied and unverifiable resumes before starting an SDK writer', { timeout: 15000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'claude-owner-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const dir = join(cwd, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, sessionId + '.jsonl'), JSON.stringify({
    uuid: randomUUID(), parentUuid: null, sessionId, cwd, timestamp: new Date().toISOString(),
    type: 'user', message: { role: 'user', content: 'fixture' },
  }) + '\n');
  const cli = join(cwd, 'claude');
  writeFileSync(cli, '#!/bin/sh\n[ "$*" = "agents --json" ] || exit 1\ncat "$HOME/agents"\n', { mode: 0o700 });
  const path = join(cwd, 'server.sock');
  const child = spawn(process.execPath, ['src/main.ts', 'serve'], {
    env: { PATH: process.env.PATH, HOME: cwd, CLAUDE_APP_SERVER_SOCKET: path, CLAUDE_CODE_EXECUTABLE: cli },
    signal: t.signal,
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
  });
  assert.match(String((await once(child.stderr, 'data'))[0]), /listening/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const socket = connect(path);
  t.after(() => socket.destroy());
  const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
  let id = 0;
  async function call(method) {
    socket.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { sessionId, cwd } }) + '\n');
    return JSON.parse((await replies.next()).value);
  }
  writeFileSync(join(cwd, 'agents'), JSON.stringify([{ kind: 'interactive', sessionId, pid: 42 }]));
  assert.equal((await call('session/resume')).error.code, -32004);
  writeFileSync(join(cwd, 'agents'), 'invalid');
  assert.equal((await call('session/resume')).error.code, -32005);
  assert.deepEqual((await call('session/status')).result.sessions, []);
});
