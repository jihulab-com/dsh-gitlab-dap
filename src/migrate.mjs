import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fingerprint, FLOW, mergeRequest, originOf, requireValue, TERMINAL } from './domain.mjs';
import { Journal } from './journal.mjs';

export function migrate({ source, stateDir, legacyScope, instance, serverName, userId }) {
  requireValue(typeof legacyScope === 'string' && legacyScope.length > 0 && /^[1-9][0-9]*$/u.test(userId),
    'MIGRATION_ARGUMENT', 'Provide the exact legacy scope and verified numeric GitLab user ID.');
  requireValue(/^[A-Za-z0-9_-]{1,32}$/u.test(serverName), 'MIGRATION_ARGUMENT', 'Invalid connection name.');
  instance = originOf(instance).origin;
  source = resolve(source);
  const stat = lstatSync(source);
  requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16777216,
    'MIGRATION_SOURCE', 'Source must be a regular legacy SQLite file up to 16 MiB, not a symlink.');
  const db = new DatabaseSync(source, { readOnly: true });
  let rows;
  try {
    const columns = db.prepare('PRAGMA table_info(runs)').all().map((column) => column.name);
    requireValue(JSON.stringify(columns) === JSON.stringify(['id', 'target', 'created_at', 'payload']),
      'MIGRATION_SCHEMA', 'Expected the WorkBuddy gitlab-collaboration 0.3.1 JSON-payload journal schema.');
    rows = db.prepare('SELECT id, payload FROM runs ORDER BY created_at').all();
  } finally { db.close(); }
  const scope = fingerprint([instance, serverName, String(userId)]);
  const records = [];
  for (const row of rows) {
    const old = JSON.parse(row.payload);
    requireValue(old.schema_version === 1 && old.run_id === row.id, 'MIGRATION_SCHEMA', 'Unknown legacy receipt version or identity.');
    if (old.scope !== legacyScope) continue;
    const target = mergeRequest(old.mr_url, instance);
    requireValue(old.flow === FLOW && old.project === target.project && /^[a-f0-9]{40,64}$/u.test(old.head_sha) &&
      /^[a-f0-9-]{36}$/u.test(old.run_id) && Number.isFinite(Date.parse(old.created_at)),
    'MIGRATION_SCHEMA', 'Invalid legacy target, Flow, head, run ID, or timestamp.');
    requireValue(old.workflow_id === null || (Number.isSafeInteger(old.workflow_id) && old.workflow_id > 0),
      'MIGRATION_SCHEMA', 'Invalid legacy workflow ID.');
    const webUrl = old.web_url ? originOf(old.web_url) : null;
    requireValue((!old.workflow_id || webUrl) && (!webUrl || webUrl.origin === instance),
      'MIGRATION_SCHEMA', 'Legacy session link is absent or belongs to another instance.');
    requireValue(typeof old.phase === 'string' && old.phase.length <= 100 &&
      Array.isArray(old.inputs) && old.inputs.every((input) => /^[a-f0-9]{64}$/u.test(input.prompt_digest) && Number.isFinite(Date.parse(input.recorded_at))),
    'MIGRATION_SCHEMA', 'Invalid legacy state or input digest.');
    records.push({
      run_id: old.run_id, scope, instance, user_id: String(userId), project: target.project,
      mr_url: target.url, head: old.head_sha, flow: FLOW,
      source_session: `legacy:${old.task_kind === 'workbuddy_task' ? 'workbuddy_task' : 'local_label'}:${String(old.task_id).slice(0, 200)}`,
      authorization_ref: `legacy-receipt:${old.run_id}`, workflow_id: old.workflow_id,
      web_url: webUrl?.href ?? null, status: old.phase,
      active: TERMINAL.has(old.phase) || old.phase === 'not_created' ? 0 : 1,
      created_at: old.created_at, updated_at: old.created_at, inputs: old.inputs,
    });
  }
  requireValue(records.length > 0, 'MIGRATION_EMPTY', 'No receipts match that legacy scope. No destination was opened.');
  const journal = new Journal(resolve(stateDir));
  try { return { ...journal.importLegacy(records), scope, legacy_inputs_blocked: records.filter((run) => run.inputs.length).length }; }
  finally { journal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(
      ['source', 'state-dir', 'legacy-scope', 'instance', 'server-name', 'user-id'].map((name) => [name, { type: 'string' }])) });
    const output = migrate({ source: values.source, stateDir: values['state-dir'], legacyScope: values['legacy-scope'],
      instance: values.instance ?? 'https://jihulab.com', serverName: values['server-name'] ?? 'gitlab', userId: values['user-id'] });
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error.code ?? 'MIGRATION_FAILED', message: 'Migration stopped. Check the source schema, exact scope, identity mapping, and destination conflicts. Source is unchanged.' })}\n`);
    process.exitCode = 1;
  }
}
