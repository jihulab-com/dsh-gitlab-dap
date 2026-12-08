import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/migrate.mjs';
import { Journal } from '../src/journal.mjs';
import { fingerprint } from '../src/domain.mjs';
import { MR, HEAD, SESSION } from './helpers.mjs';

const legacyScope = 'https://jihulab.com:user-42';
function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dap-migrate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'sessions.sqlite3');
  const old = { schema_version: 1, run_id: '12345678-1234-1234-1234-123456789abc', scope: legacyScope,
    instance: 'jihulab.com', project: 'group/project', mr_url: MR, head_sha: HEAD, flow: 'code_review/v1',
    task_kind: 'workbuddy_task', task_id: 'old-chat', created_at: '2026-11-13T08:00:00+00:00',
    authorization_ref: 'Original authorization evidence', workflow_id: 123, web_url: SESSION,
    phase: 'input_required', observations: [],
    inputs: [{ prompt_digest: 'a'.repeat(64), decision: 'answer', authorization_ref: 'legacy approval', recorded_at: '2026-11-13T08:05:00+00:00' }], ...overrides };
  const db = new DatabaseSync(source);
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, target TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL)');
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?)').run(old.run_id, 'legacy-target-hash', old.created_at, JSON.stringify(old));
  db.close();
  return { old, options: { source, stateDir: join(directory, 'new'), legacyScope, instance: 'https://jihulab.com', serverName: 'gitlab', userId: '42' } };
}

test('legacy payload journal imports atomically, remains unchanged, and blocks ambiguous old inputs', (t) => {
  const { old, options } = fixture(t);
  const before = readFileSync(options.source);
  const imported = migrate(options);
  assert.equal(imported.imported, 1);
  assert.equal(imported.legacy_inputs_blocked, 1);
  assert.equal(migrate(options).already_present, 1);
  assert.deepEqual(readFileSync(options.source), before);
  const journal = new Journal(options.stateDir);
  try {
    const run = journal.get(old.run_id, imported.scope);
    assert.equal(run.workflow_id, 123);
    assert.equal(run.status, 'input_required');
    assert.equal(run.head, HEAD);
    assert.equal(run.source_session, 'legacy:workbuddy_task:old-chat');
    journal.observe(run.run_id, run.scope, { workflow_id: 123, status: 'input_required', pending_key: 'new-digest' });
    assert.throws(() => journal.reserveInput(run.run_id, run.scope, 'new-digest'), { code: 'LEGACY_INPUT_AMBIGUOUS' });
  } finally { journal.close(); }
});

test('legacy uncertain launch still prevents a new start', (t) => {
  const { old, options } = fixture(t, { phase: 'start_unknown', workflow_id: null, web_url: undefined, inputs: [] });
  const { scope } = migrate(options);
  const journal = new Journal(options.stateDir);
  try {
    const result = journal.reserve({ scope, mr_url: MR }, true);
    assert.equal(result.may_start, false);
    assert.equal(result.run.run_id, old.run_id);
    assert.equal(result.run.workflow_id, null);
  } finally { journal.close(); }
});

test('migration refuses other scopes and conflicts instead of replacing an active receipt', (t) => {
  const { options } = fixture(t);
  assert.throws(() => migrate({ ...options, legacyScope: 'another-user' }), { code: 'MIGRATION_EMPTY' });
  const scope = fingerprint(['https://jihulab.com', 'gitlab', '42']);
  const journal = new Journal(options.stateDir);
  try {
    const original = journal.reserve({ scope, instance: 'https://jihulab.com', user_id: '42', project: 'group/project',
      mr_url: MR, head: HEAD, flow: 'code_review/v1', source_session: 'new-chat', authorization_ref: 'approval' });
    assert.throws(() => migrate(options));
    assert.equal(journal.list(scope).length, 1);
    assert.equal(journal.list(scope)[0].run_id, original.run.run_id);
  } finally { journal.close(); }
});
