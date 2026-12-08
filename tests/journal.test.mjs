import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Journal } from '../src/journal.mjs';
import { MR, HEAD } from './helpers.mjs';

const execute = promisify(execFile);
const record = { scope: 'scope', instance: 'https://jihulab.com', user_id: '42', project: 'group/project',
  mr_url: MR, head: HEAD, flow: 'code_review/v1', source_session: 'session-a', authorization_ref: 'approval:1' };
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'dap-journal-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('multiple processes reserve a target only once and reopen its receipt', async (t) => {
  const path = directory(t);
  const outputs = await Promise.all(Array.from({ length: 8 }, () => execute(process.execPath,
    ['tests/journal-worker.mjs', path, JSON.stringify(record)])));
  const receipts = outputs.map((output) => JSON.parse(output.stdout));
  assert.equal(receipts.filter((r) => r.may_start).length, 1);
  const journal = new Journal(path);
  try {
    assert.equal(journal.list('scope').length, 1);
    assert.equal(journal.reserve({ ...record, head: 'b'.repeat(40) }, true).may_start, false);
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.equal(statSync(join(path, 'journal.sqlite3')).mode & 0o777, 0o600);
  } finally { journal.close(); }
});

test('future journal versions fail closed without rewriting the database', (t) => {
  const path = directory(t);
  new Journal(path).close();
  const file = join(path, 'journal.sqlite3');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 99'); db.close();
  const before = readFileSync(file);
  assert.throws(() => new Journal(path), { code: 'JOURNAL_VERSION' });
  assert.deepEqual(readFileSync(file), before);
});

test('symlink journals are rejected without changing their target', (t) => {
  const path = directory(t);
  const target = join(path, 'other'); writeFileSync(target, 'untouched');
  symlinkSync(target, join(path, 'journal.sqlite3'));
  assert.throws(() => new Journal(path), { code: 'STATE_PATH' });
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('a stale poll cannot reopen a completed receipt', (t) => {
  const journal = new Journal(directory(t));
  try {
    const { run } = journal.reserve(record);
    journal.bind(run.run_id, record.scope, { workflow_id: 1, web_url: 'https://jihulab.com/session/1', status: 'finished', pending_key: null });
    journal.observe(run.run_id, record.scope, { workflow_id: 1, status: 'running', pending_key: null });
    assert.equal(journal.get(run.run_id, record.scope).status, 'finished');
  } finally { journal.close(); }
});

test('Windows is refused with a clear message before touching the state directory', (t) => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', original));
  assert.throws(() => new Journal(join(tmpdir(), 'dap-never-created')), { code: 'UNSUPPORTED_PLATFORM' });
});
