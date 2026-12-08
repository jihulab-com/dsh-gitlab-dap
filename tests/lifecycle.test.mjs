import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools, { defineTool } from '@deepseek-ai/dsh-tools';
import Skills from '@deepseek-ai/dsh-skill';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import { Session } from '@deepseek-ai/dsh-session';
import Agents from '@deepseek-ai/dsh-agent';
import Jobs from '@deepseek-ai/dsh-jobs-local';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import * as Plugin from '../src/index.mjs';
import { MR, HEAD, result, session } from './helpers.mjs';

async function boot(directory, state) {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  await ctx.plugin(NativeExecutor);
  await ctx.plugin(Skills);
  await ctx.plugin(SessionProjections);
  await ctx.plugin(Agents);
  await ctx.plugin(Jobs);
  ctx.jobs.attachController('test');
  ctx.provide('approval', { request: async () => state.allowed ? 'allowed-once' : 'rejected' });
  const replies = {
    get_user: () => result({ id: 42, web_url: 'https://jihulab.com/user42' }),
    get_merge_request: () => result({ webUrl: MR, diffHeadSha: HEAD }),
    list_duo_agents_and_flows: () => result({ items: [], pageInfo: { hasNextPage: false } }),
    list_duo_sessions: () => result({ sessions: [], pageInfo: { hasNextPage: false } }),
    start_duo_session: () => { state.starts++; return session('created'); },
    get_duo_session: () => { state.polls++; return session(state.status, 'Actual remote answer'); },
    send_duo_session_input: () => session('running'),
  };
  const parameters = {
    me: { type: 'boolean' }, url: { type: 'string' }, project_id: { type: 'string' },
    first: { type: 'number' }, after: { type: 'string' },
    flow: { type: 'string' }, goal: { type: 'string', description: 'code_review/v1 accepts the full MR URL' },
    workflow_id: { type: 'number' }, human_approval: { type: 'boolean' }, human_message: { type: 'string' },
  };
  for (const [name, execute] of Object.entries(replies)) {
    ctx.tools.register(defineTool({ name: `mcp__gitlab__${name}`, description: name, parameters,
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute }));
  }
  await ctx.plugin(Plugin, { stateDir: directory });
  const scope = ctx.plugin(() => {});
  const agent = { id: 'restart-session', session: Session.create('restart-session'), ctx: scope.ctx,
    options: {}, status: 'idle', inbox: {}, model: {}, send() {}, followup() {}, inject() {}, cancel() {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' }) }),
    runMaintenance: (fn) => fn(new AbortController().signal), whenIdle: () => Promise.resolve() };
  await ctx.agents.register(agent);
  const call = async (name, args = {}) => {
    const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `call-${name}`, name, arguments: JSON.stringify(args) }] });
    return batch.results[0].result;
  };
  return { ctx, agent, call };
}

test('real DSH runtime authorizes, persists, restarts observation, and cancels only local waiting', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dap-lifecycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = { starts: 0, polls: 0, status: 'running', allowed: false };
  let runtime = await boot(directory, state);
  t.after(async () => runtime.ctx.fiber.dispose());
  const denied = await runtime.call('gitlab_dap_review', { mr_url: MR });
  assert.equal(denied.isError, true);
  assert.equal(state.starts, 0);
  state.allowed = true;
  const started = await runtime.call('gitlab_dap_review', { mr_url: MR });
  assert.equal(started.isError, false, JSON.stringify(started));
  const runId = started.value.run.run_id;
  const watched = await runtime.call('gitlab_dap_watch', { run_id: runId });
  assert.equal(watched.isError, false, JSON.stringify(watched));
  assert.equal(runtime.ctx.jobs.list(runtime.agent.id).length, 1);
  await runtime.ctx.fiber.dispose();
  const pollsBefore = state.polls;
  runtime = await boot(directory, state);
  for (let i = 0; i < 100 && state.polls === pollsBefore; i++) await setImmediate();
  assert.ok(state.polls > pollsBefore, 'the original workflow was queried after restart');
  assert.equal(state.starts, 1);
  const running = runtime.ctx.jobs.list(runtime.agent.id).filter((job) => job.status === 'running');
  assert.equal(running.length, 1);
  const stopped = await runtime.call('gitlab_dap_stop_watch', { run_id: runId });
  assert.equal(stopped.isError, false, JSON.stringify(stopped));
  for (let i = 0; i < 100 && runtime.ctx.jobs.get(running[0].id, runtime.agent.id).status === 'running'; i++) await setImmediate();
  assert.equal(runtime.ctx.jobs.get(running[0].id, runtime.agent.id).status, 'killed');
  assert.equal(state.starts, 1);
  const receipt = await runtime.call('gitlab_dap_runs');
  assert.equal(receipt.value.runs[0].watch, 0);
  assert.equal(receipt.value.runs[0].workflow_id, 123);
});
