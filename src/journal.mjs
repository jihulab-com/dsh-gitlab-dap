import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireValue, TERMINAL } from './domain.mjs';

export class Journal {
  constructor(directory) {
    // Ownership and permission checks below rely on POSIX uids and modes.
    requireValue(process.platform !== 'win32', 'UNSUPPORTED_PLATFORM',
      'dsh-gitlab-dap supports macOS and Linux. Windows is not supported yet.');
    requireValue(isAbsolute(directory), 'STATE_PATH', 'stateDir must be an absolute private directory outside repositories.');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dir = lstatSync(directory);
    requireValue(dir.isDirectory() && !dir.isSymbolicLink() && dir.uid === process.getuid?.(),
      'STATE_PATH', 'stateDir must be a directory owned by the current user, not a symlink.');
    chmodSync(directory, 0o700);
    const filename = join(directory, 'journal.sqlite3');
    try { closeSync(openSync(filename, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const file = lstatSync(filename);
    requireValue(file.isFile() && !file.isSymbolicLink() && file.uid === dir.uid && file.nlink === 1,
      'STATE_PATH', 'Journal must be a regular file owned by the current user.');
    chmodSync(filename, 0o600);
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    try {
      this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get().user_version;
        requireValue(version === 0 || version === 1, 'JOURNAL_VERSION', 'Unsupported journal version. Keep the existing file and use its compatible plugin.');
        const application = this.db.prepare('PRAGMA application_id').get().application_id;
        const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
        requireValue(version === 0 ? tables.length === 0 : application === 0x44534847,
          'JOURNAL_VERSION', 'This database belongs to another journal implementation. Keep it separate until migrated.');
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS runs (
            run_id TEXT PRIMARY KEY, scope TEXT NOT NULL, instance TEXT NOT NULL,
            user_id TEXT NOT NULL, project TEXT NOT NULL, mr_url TEXT NOT NULL,
            head TEXT NOT NULL, flow TEXT NOT NULL, source_session TEXT NOT NULL,
            authorization_ref TEXT NOT NULL, workflow_id INTEGER, web_url TEXT,
            status TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
            pending_key TEXT, watch INTEGER NOT NULL DEFAULT 0, watch_session TEXT, reconciliation_ref TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS one_active_target ON runs(scope, mr_url, flow) WHERE active = 1;
          CREATE UNIQUE INDEX IF NOT EXISTS one_remote_workflow ON runs(scope, workflow_id) WHERE workflow_id IS NOT NULL;
          CREATE TABLE IF NOT EXISTS inputs (
            run_id TEXT NOT NULL REFERENCES runs(run_id), pending_key TEXT NOT NULL,
            status TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (run_id, pending_key)
          );
          PRAGMA user_version = 1;
          PRAGMA application_id = 1146308679;
        `);
      });
    } catch (error) { this.db.close(); throw error; }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  get(runId, scope) {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id = ? AND scope = ?').get(runId, scope);
    requireValue(row, 'RUN_NOT_FOUND', 'No journal receipt for this run and authenticated identity.');
    return { ...row };
  }

  list(scope) {
    return this.db.prepare('SELECT * FROM runs WHERE scope = ? ORDER BY created_at DESC').all(scope).map((row) => ({ ...row }));
  }

  findWorkflow(scope, workflowId) {
    return this.db.prepare('SELECT * FROM runs WHERE scope = ? AND workflow_id = ?').get(scope, workflowId);
  }

  latest(scope, mrUrl) {
    return this.db.prepare('SELECT * FROM runs WHERE scope = ? AND mr_url = ? ORDER BY active DESC, rowid DESC LIMIT 1').get(scope, mrUrl);
  }

  reserve(record, newAttempt = false) {
    return this.transaction(() => {
      const existing = this.latest(record.scope, record.mr_url);
      if (existing && (existing.active || !newAttempt)) return { may_start: false, run: { ...existing } };
      const now = new Date().toISOString();
      const run = { ...record, run_id: randomUUID(), status: 'start_unknown', created_at: now, updated_at: now };
      this.db.prepare(`INSERT INTO runs
        (run_id, scope, instance, user_id, project, mr_url, head, flow, source_session, authorization_ref, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        run.run_id, run.scope, run.instance, run.user_id, run.project, run.mr_url, run.head,
        run.flow, run.source_session, run.authorization_ref, run.status, now, now);
      return { may_start: true, run: this.get(run.run_id, run.scope) };
    });
  }

  bind(runId, scope, observation) {
    return this.transaction(() => {
      const run = this.get(runId, scope);
      requireValue(run.status !== 'not_created', 'CLOSED_RESERVATION', 'This reservation was reconciled as not created.');
      requireValue(!run.workflow_id || run.workflow_id === observation.workflow_id, 'WORKFLOW_MISMATCH', 'Receipt is already bound to another workflow.');
      this.db.prepare('UPDATE runs SET workflow_id = ?, web_url = ? WHERE run_id = ?')
        .run(observation.workflow_id, observation.web_url, runId);
      return this.observe(runId, scope, observation);
    });
  }

  observe(runId, scope, observation) {
    const run = this.get(runId, scope);
    requireValue(run.workflow_id === observation.workflow_id, 'WORKFLOW_MISMATCH', 'Remote response identifies a different workflow.');
    // Terminal receipts never reopen due to a stale concurrent polling response.
    if (!run.active) return run;
    this.db.prepare('UPDATE runs SET status = ?, active = ?, pending_key = ?, updated_at = ? WHERE run_id = ?')
      .run(observation.status, TERMINAL.has(observation.status) ? 0 : 1,
        observation.pending_key, new Date().toISOString(), runId);
    return this.get(runId, scope);
  }

  reserveInput(runId, scope, pendingKey) {
    return this.transaction(() => {
      const run = this.get(runId, scope);
      requireValue(run.active && run.pending_key === pendingKey, 'STALE_INPUT', 'The pending request has changed. Refresh the original session.');
      requireValue(!this.db.prepare("SELECT 1 FROM inputs WHERE run_id = ? AND status = 'legacy_blocked'").get(runId),
        'LEGACY_INPUT_AMBIGUOUS', 'This imported workflow has historical input with an incompatible digest. Handle further input on its GitLab page.');
      // A prompt GitLab explicitly rejected may be submitted again after a new approval.
      const retried = this.db.prepare("UPDATE inputs SET status = 'input_unknown', created_at = ? WHERE run_id = ? AND pending_key = ? AND status = 'rejected'")
        .run(new Date().toISOString(), runId, pendingKey);
      if (retried.changes === 1) return true;
      const result = this.db.prepare('INSERT OR IGNORE INTO inputs VALUES (?, ?, ?, ?)')
        .run(runId, pendingKey, 'input_unknown', new Date().toISOString());
      return result.changes === 1;
    });
  }

  rejectInput(runId, scope, pendingKey) {
    this.get(runId, scope);
    this.db.prepare("UPDATE inputs SET status = 'rejected' WHERE run_id = ? AND pending_key = ? AND status = 'input_unknown'")
      .run(runId, pendingKey);
  }

  inputSent(runId, pendingKey) {
    this.db.prepare("UPDATE inputs SET status = 'sent' WHERE run_id = ? AND pending_key = ?").run(runId, pendingKey);
  }

  setWatch(runId, scope, enabled, sessionId = null) {
    this.get(runId, scope);
    this.db.prepare('UPDATE runs SET watch = ?, watch_session = COALESCE(?, watch_session) WHERE run_id = ?')
      .run(enabled ? 1 : 0, sessionId, runId);
  }

  closeUnstarted(runId, scope, reference) {
    return this.transaction(() => {
      const run = this.get(runId, scope);
      requireValue(run.active && !run.workflow_id && run.status === 'start_unknown',
        'RECONCILIATION_STATE', 'Only an uncertain unbound launch can be reconciled.');
      this.db.prepare("UPDATE runs SET status = 'not_created', active = 0, reconciliation_ref = ?, updated_at = ? WHERE run_id = ?")
        .run(reference, new Date().toISOString(), runId);
      return this.get(runId, scope);
    });
  }

  importLegacy(records) {
    return this.transaction(() => {
      let imported = 0;
      for (const run of records) {
        const old = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(run.run_id);
        if (old) {
          requireValue(old.scope === run.scope && old.mr_url === run.mr_url && old.workflow_id === run.workflow_id,
            'MIGRATION_CONFLICT', 'A receipt with the same ID has a different identity or workflow.');
          continue;
        }
        this.db.prepare(`INSERT INTO runs (run_id, scope, instance, user_id, project, mr_url, head, flow,
          source_session, authorization_ref, workflow_id, web_url, status, active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          run.run_id, run.scope, run.instance, run.user_id, run.project, run.mr_url, run.head, run.flow,
          run.source_session, run.authorization_ref, run.workflow_id, run.web_url, run.status,
          run.active, run.created_at, run.updated_at);
        for (const input of run.inputs) {
          this.db.prepare('INSERT INTO inputs VALUES (?, ?, ?, ?)')
            .run(run.run_id, `legacy:${input.prompt_digest}`, 'legacy_blocked', input.recorded_at);
        }
        imported++;
      }
      return { imported, already_present: records.length - imported };
    });
  }

  close() { this.db.close(); }
}
