import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, MR, HEAD, SESSION, observed, result, session } from './helpers.mjs';
import { DapError } from '../src/domain.mjs';

const rejected = () => Object.assign(new DapError('MCP_FAILED', 'rejected'), { remoteRejected: true });

test('starts once under concurrent calls and retains the original workflow after a head change', async (t) => {
  const f = fixture(t);
  const values = await Promise.all(Array.from({ length: 12 }, () => f.coordinator.review({ mr_url: MR }, f.exec)));
  assert.equal(f.calls.filter((c) => c.raw === 'start_duo_session').length, 1);
  const run = values.find((value) => value.state === 'started').run;
  assert.equal(run.head, HEAD);
  f.state.head = 'b'.repeat(40);
  const again = await f.coordinator.review({ mr_url: MR, new_attempt: true }, f.exec);
  assert.equal(again.run.workflow_id, 123);
  assert.equal(f.calls.filter((c) => c.raw === 'start_duo_session').length, 1);
});

test('lost start response and empty history never permit a duplicate start', async (t) => {
  const f = fixture(t, { start_duo_session: () => { throw new Error('lost response'); } });
  const initial = await f.coordinator.review({ mr_url: MR }, f.exec);
  assert.equal(initial.state, 'start_unknown');
  const repeated = await f.coordinator.review({ mr_url: MR, new_attempt: true }, f.exec);
  assert.equal(repeated.run.run_id, initial.run.run_id);
  assert.deepEqual(repeated.candidates, []);
  assert.equal(f.calls.filter((c) => c.raw === 'start_duo_session').length, 1);
});

test('a failed receipt write still returns the known remote workflow ID', async (t) => {
  const f = fixture(t);
  f.journal.bind = () => { throw new Error('disk full'); };
  const receipt = await f.coordinator.review({ mr_url: MR }, f.exec);
  assert.equal(receipt.state, 'receipt_write_failed');
  assert.equal(receipt.observation.workflow_id, 123);
  assert.equal(receipt.observation.web_url, SESSION);
});

test('uncertain launch requires explicit reconciliation before another authorized attempt', async (t) => {
  const f = fixture(t, { start_duo_session: () => { throw new Error('lost'); } });
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.coordinator.authorize = async () => { throw new Error('not confirmed'); };
  const args = { run_id: run.run_id, evidence: 'Operator checked the dispatch log and confirmed rejection before creation.' };
  await assert.rejects(f.coordinator.reconcile(args, f.exec), /not confirmed/);
  assert.equal(f.journal.get(run.run_id, run.scope).active, 1);
  f.coordinator.authorize = async () => {};
  const reconciled = await f.coordinator.reconcile(args, f.exec);
  assert.equal(reconciled.run.status, 'not_created');
  assert.equal((await f.coordinator.status(run.run_id, f.exec)).state, 'not_created');
  f.handlers.start_duo_session = () => session('created');
  const fresh = await f.coordinator.review({ mr_url: MR, new_attempt: true }, f.exec);
  assert.equal(fresh.state, 'started');
});

test('new attempts require a completed receipt and explicit new_attempt', async (t) => {
  const f = fixture(t);
  const first = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('finished', 'Session finished, but no final answer was produced.');
  const finished = await f.coordinator.status(first.run.run_id, f.exec);
  assert.equal(finished.observation.review_verdict, 'not_inferred');
  assert.equal(finished.run.active, 0);
  await f.coordinator.review({ mr_url: MR }, f.exec);
  assert.equal(f.calls.filter((c) => c.raw === 'start_duo_session').length, 1);
  f.handlers.start_duo_session = () => session('created', 'New attempt', { workflow_id: 124 });
  const second = await f.coordinator.review({ mr_url: MR, new_attempt: true }, f.exec);
  assert.equal(second.run.workflow_id, 124);
  assert.notEqual(second.run.run_id, first.run.run_id);
});

test('authorization rejection and head changes prevent remote writes', async (t) => {
  const f = fixture(t);
  f.coordinator.authorize = async () => { throw new Error('denied'); };
  await assert.rejects(f.coordinator.review({ mr_url: MR }, f.exec), /denied/);
  f.coordinator.authorize = async () => { f.state.head = 'b'.repeat(40); };
  await assert.rejects(f.coordinator.review({ mr_url: MR }, f.exec), { code: 'HEAD_CHANGED' });
  assert.equal(f.calls.filter((c) => c.write).length, 0);
  assert.equal(f.journal.list((await f.coordinator.identity(f.exec)).scope).length, 0);
});

test('identity changes and wrong-instance URLs stop before writes', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.coordinator.review({ mr_url: MR.replace('jihulab.com', 'example.com') }, f.exec), { code: 'WRONG_INSTANCE' });
  f.coordinator.authorize = async () => { f.state.user = 43; };
  await assert.rejects(f.coordinator.review({ mr_url: MR }, f.exec), { code: 'IDENTITY_CHANGED' });
  assert.equal(f.calls.filter((c) => c.write).length, 0);
});

test('all history pages are checked and external active sessions block starts', async (t) => {
  const f = fixture(t);
  f.handlers.list_duo_sessions = (args) => result(args.after ? {
    sessions: [observed(99)], pageInfo: { hasNextPage: false },
  } : { sessions: [], pageInfo: { hasNextPage: true, endCursor: 'next' } });
  const value = await f.coordinator.review({ mr_url: MR }, f.exec);
  assert.equal(value.state, 'recovery_required');
  assert.equal(value.candidates[0].id, 99);
  assert.equal(f.calls.filter((c) => c.write).length, 0);
});

test('history matches the MR by source link or exact URL goal, never by iid alone', async (t) => {
  const f = fixture(t);
  const other = 'https://jihulab.com/group/other/-/merge_requests/7';
  f.state.history = [
    observed(97, {}, other),
    { id: 98, status: 'running', flow: 'code_review/v1', goal: '7', created_at: new Date().toISOString() },
    observed(99, { flow: 'developer/v1' }),
  ];
  const started = await f.coordinator.review({ mr_url: MR }, f.exec);
  assert.equal(started.state, 'started');

  const g = fixture(t);
  g.state.history = [{ id: 99, status: 'running', flow: 'code_review/v1', goal: MR }];
  const legacy = await g.coordinator.review({ mr_url: MR }, g.exec);
  assert.equal(legacy.state, 'recovery_required');
  assert.deepEqual(legacy.candidates.map((item) => item.id), [99]);
  assert.equal(g.calls.filter((c) => c.write).length, 0);
});

test('check reports a missing server version tool instead of failing', async (t) => {
  const f = fixture(t);
  const schema = f.bridge.schema;
  const call = f.bridge.call;
  f.bridge.schema = (name) => {
    if (name === 'get_server_version') throw new DapError('MISSING_TOOL', 'not exposed');
    return schema(name);
  };
  f.bridge.call = (raw, ...rest) => {
    if (raw === 'get_server_version') f.bridge.schema(raw);
    return call.call(f.bridge, raw, ...rest);
  };
  const value = await f.coordinator.check(MR, f.exec);
  assert.equal(value.server, null);
  assert.equal(value.server_version, 'not_exposed_by_mcp');
  assert.equal(value.capabilities.flow, 'code_review/v1');

  f.bridge.schema = schema;
  f.handlers.get_server_version = () => { throw new DapError('AUTH_REQUIRED', 'expired'); };
  await assert.rejects(f.coordinator.check(MR, f.exec), { code: 'AUTH_REQUIRED' });
});

test('incomplete or repeated pagination cannot authorize a start', async (t) => {
  const f = fixture(t);
  f.handlers.list_duo_sessions = () => result({ sessions: [], pageInfo: { hasNextPage: true, endCursor: 'same' } });
  await assert.rejects(f.coordinator.review({ mr_url: MR }, f.exec), { code: 'PAGINATION' });
  assert.equal(f.calls.filter((c) => c.write).length, 0);
});

test('flow names alone do not establish code_review/v1 support', async (t) => {
  const f = fixture(t);
  const schema = f.bridge.schema;
  f.bridge.schema = (name) => {
    const value = schema(name);
    if (name === 'start_duo_session') value.parameters.properties.goal.description = 'A goal';
    return value;
  };
  f.handlers.list_duo_agents_and_flows = () => result({ items: [{ name: 'Code review', can_start_session: true }], pageInfo: { hasNextPage: false } });
  await assert.rejects(f.coordinator.review({ mr_url: MR }, f.exec), { code: 'FLOW_UNVERIFIED' });
});

test('recovery errors preserve an existing workflow and isolate another account', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  for (const code of ['401', '403', '404', 'ETIMEDOUT']) {
    f.handlers.get_duo_session = () => { throw Object.assign(new Error('unavailable'), { code }); };
    await assert.rejects(f.coordinator.status(run.run_id, f.exec), { code });
    assert.equal(f.journal.get(run.run_id, run.scope).workflow_id, 123);
  }
  f.state.user = 50;
  await assert.rejects(f.coordinator.status(run.run_id, f.exec), { code: 'RUN_NOT_FOUND' });
});

test('pending input follows the contract, is authorized once per send, and is deduplicated', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('input_required', 'Which files should I review?');
  const { observation } = await f.coordinator.status(run.run_id, f.exec);
  const args = { run_id: run.run_id, pending_key: observation.pending_key, decision: 'answer', message: 'Only src/' };
  await f.coordinator.input(args, f.exec);
  await assert.rejects(f.coordinator.input(args, f.exec), { code: 'INPUT_ALREADY_SENT' });
  const calls = f.calls.filter((c) => c.raw === 'send_duo_session_input');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { workflow_id: 123, human_approval: false, human_message: 'Only src/' });
  const file = readFileSync(join(f.directory, 'journal.sqlite3'));
  assert.equal(file.includes(Buffer.from('Only src/')), false);
  assert.equal(file.includes(Buffer.from('Which files')), false);
});

test('approval cannot carry a message and stale prompts are not submitted', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('tool_call_approval_required', 'Publish one comment?');
  const { observation } = await f.coordinator.status(run.run_id, f.exec);
  const args = { run_id: run.run_id, pending_key: observation.pending_key, decision: 'approve' };
  await assert.rejects(f.coordinator.input({ ...args, message: 'yes' }, f.exec), { code: 'INVALID_INPUT' });
  f.coordinator.authorize = async () => { f.state.status = session('tool_call_approval_required', 'Publish two comments?'); };
  await assert.rejects(f.coordinator.input(args, f.exec), { code: 'STALE_INPUT' });
  assert.equal(f.calls.filter((c) => c.raw === 'send_duo_session_input').length, 0);
});

test('lost input response is never automatically resent', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('plan_approval_required', 'Review these files?');
  const { observation } = await f.coordinator.status(run.run_id, f.exec);
  f.handlers.send_duo_session_input = () => { throw new Error('lost'); };
  const args = { run_id: run.run_id, pending_key: observation.pending_key, decision: 'reject', message: 'Limit the scope' };
  assert.equal((await f.coordinator.input(args, f.exec)).state, 'input_unknown');
  await assert.rejects(f.coordinator.input(args, f.exec), { code: 'INPUT_ALREADY_SENT' });
});

test('unknown remote states stop observation and preserve artifacts without inventing success', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('future_state', 'Needs manual inspection', { created_notes: [{ url: `${MR}#note_1` }] });
  const observed = [];
  const final = await f.coordinator.watch(run.run_id, f.exec, (value) => observed.push(value));
  assert.equal(final.observation.outcome, 'manual');
  assert.equal(final.observation.artifacts[0].url, `${MR}#note_1`);
  assert.equal(final.run.active, 1);
  assert.equal(observed.length, 1);
});

test('watch respects poll hints and cancellation does not write remotely', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  const waits = [];
  await f.coordinator.watch(run.run_id, f.exec, () => {}, async (ms) => {
    waits.push(ms); f.state.status = session('finished', 'Review complete');
  });
  assert.deepEqual(waits, [7000]);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(f.coordinator.watch(run.run_id, { ...f.exec, signal: abort.signal }, () => {}), { name: 'AbortError' });
  assert.equal(f.calls.filter((c) => c.write).length, 1);
});

test('summary paginates each facet, retains source links, and detects changed head', async (t) => {
  const f = fixture(t);
  f.handlers.get_merge_request = (args) => {
    if (!args.include) return result({ webUrl: MR, diffHeadSha: f.state.head });
    const facet = args.include[0];
    const next = !!args[`${facet}_after`];
    if (facet === 'pipelines' && next) f.state.head = 'b'.repeat(40);
    return result({ [facet]: { nodes: [{ webUrl: MR }], pageInfo: { hasNextPage: !next, endCursor: 'next' } } });
  };
  const summary = await f.coordinator.summary(MR, f.exec);
  assert.equal(summary.mr_url, MR);
  assert.equal(summary.revision_changed, true);
  for (const facet of Object.values(summary.facets)) {
    assert.equal(facet.pages.length, 2);
    assert.equal(facet.pagination_complete, true);
  }
});

test('lost launch can be bound only to exact matching history after confirmation', async (t) => {
  const f = fixture(t, { start_duo_session: () => { throw new Error('lost'); } });
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.history = [observed(124, { created_at: run.created_at }, 'https://jihulab.com/group/project/-/merge_requests/8'),
    observed(123, { created_at: run.created_at })];
  await assert.rejects(f.coordinator.bind({ run_id: run.run_id, workflow_id: 124 }, f.exec), { code: 'RECOVERY_MISMATCH' });
  const recovered = await f.coordinator.bind({ run_id: run.run_id, workflow_id: 123 }, f.exec);
  assert.equal(recovered.run.workflow_id, 123);
  assert.equal(f.calls.filter((c) => c.raw === 'start_duo_session').length, 1);
});

test('an external session can be adopted without starting another Flow', async (t) => {
  const f = fixture(t);
  f.state.history = [observed(123)];
  const adopted = await f.coordinator.adopt({ mr_url: MR, workflow_id: 123 }, f.exec);
  assert.equal(adopted.run.workflow_id, 123);
  assert.equal(f.calls.filter((call) => call.write).length, 0);
});

test('summary returns an explicit byte coverage limit instead of claiming full coverage', async (t) => {
  const f = fixture(t);
  f.coordinator.config.maxSummaryBytes = 200;
  f.handlers.get_merge_request = (args) => result({ webUrl: MR, diffHeadSha: HEAD,
    ...(args.include ? { [args.include[0]]: { nodes: [{ diff: 'x'.repeat(1000) }], pageInfo: { hasNextPage: false } } } : {}),
  });
  const summary = await f.coordinator.summary(MR, f.exec);
  assert.equal(summary.facets.diffs.byte_limit_reached, true);
  assert.equal(summary.facets.diffs.pagination_complete, false);
});

test('an input GitLab explicitly rejects can be submitted again after a new approval', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('input_required', 'Which files should I review?');
  const { observation } = await f.coordinator.status(run.run_id, f.exec);
  const args = { run_id: run.run_id, pending_key: observation.pending_key, decision: 'answer', message: 'Only src/' };
  f.handlers.send_duo_session_input = () => { throw rejected(); };
  const approvalsBefore = f.state.approvals;
  assert.equal((await f.coordinator.input(args, f.exec)).state, 'input_rejected');
  f.handlers.send_duo_session_input = () => session('running');
  assert.equal((await f.coordinator.input(args, f.exec)).state, 'input_sent');
  assert.equal(f.state.approvals - approvalsBefore, 2);
  assert.equal(f.calls.filter((c) => c.raw === 'send_duo_session_input').length, 2);
  await assert.rejects(f.coordinator.input(args, f.exec), { code: 'INPUT_ALREADY_SENT' });
});

test('a rejection is not trusted when the pending request changed or the error was transient', async (t) => {
  const f = fixture(t);
  const { run } = await f.coordinator.review({ mr_url: MR }, f.exec);
  f.state.status = session('input_required', 'Which files should I review?');
  const { observation } = await f.coordinator.status(run.run_id, f.exec);
  const args = { run_id: run.run_id, pending_key: observation.pending_key, decision: 'answer', message: 'Only src/' };
  f.handlers.send_duo_session_input = () => { f.state.status = session('running'); throw rejected(); };
  assert.equal((await f.coordinator.input(args, f.exec)).state, 'input_unknown');
  await assert.rejects(f.coordinator.input(args, f.exec), { code: 'STALE_INPUT' });

  const g = fixture(t);
  const second = await g.coordinator.review({ mr_url: MR }, g.exec);
  g.state.status = session('input_required', 'Which files should I review?');
  const pending = (await g.coordinator.status(second.run.run_id, g.exec)).observation.pending_key;
  const gArgs = { run_id: second.run.run_id, pending_key: pending, decision: 'answer', message: 'Only src/' };
  g.handlers.send_duo_session_input = () => { throw Object.assign(new DapError('MCP_FAILED', 'timeout'), { remoteRejected: false }); };
  assert.equal((await g.coordinator.input(gArgs, g.exec)).state, 'input_unknown');
  await assert.rejects(g.coordinator.input(gArgs, g.exec), { code: 'INPUT_ALREADY_SENT' });
});
