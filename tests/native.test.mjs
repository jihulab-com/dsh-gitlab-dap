import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools, { defineTool } from '@deepseek-ai/dsh-tools';
import Skills from '@deepseek-ai/dsh-skill';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { Bridge, publicName } from '../src/bridge.mjs';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import * as Plugin from '../src/index.mjs';
import { MR, HEAD, result, session } from './helpers.mjs';

async function setup(t) {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  t.after(async () => { await ctx.fiber.dispose(); });
  return ctx;
}

async function invoke(ctx, name, args = {}, extras = {}) {
  const pipeline = new ToolExecutionPipeline(ctx);
  const prepared = await pipeline.prepare({ name, arguments: args, callId: 'native-call',
    signal: new AbortController().signal, ...extras });
  return pipeline.complete(prepared.exec, prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared);
}

function remote(ctx, raw, execute, server = 'gitlab', parameters = {}) {
  ctx.tools.register(defineTool({ name: publicName(server, raw), description: raw, parameters,
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute,
  }));
}

test('real DSH guard rejects direct, nested, and permissive-policy MCP writes', async (t) => {
  const ctx = await setup(t);
  let writes = 0;
  remote(ctx, 'start_duo_session', async () => { writes++; return session('created'); });
  remote(ctx, 'save_merge_request', async () => { writes++; return {}; });
  const bridge = new Bridge(ctx, 'gitlab');
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }));
  for (const extra of [{}, { parent: Symbol('untrusted-program') }]) {
    const blocked = await invoke(ctx, 'mcp__gitlab__start_duo_session', {}, extra);
    assert.equal(blocked.isError, true);
  }
  assert.equal((await invoke(ctx, 'mcp__gitlab__save_merge_request')).isError, true);
  assert.equal(writes, 0);
  const allowed = await bridge.call('start_duo_session', {}, { signal: new AbortController().signal }, true);
  assert.equal(allowed.structuredContent.workflow_id, 123);
  assert.equal(writes, 1);
  assert.equal((await invoke(ctx, 'mcp__gitlab__start_duo_session')).isError, true);
});

test('long connection names use DSH hash naming and still reject raw writes', async (t) => {
  const ctx = await setup(t);
  const server = 'a'.repeat(32);
  remote(ctx, 'start_duo_session', async () => session('created'), server);
  remote(ctx, 'list_duo_agents_and_flows', async () => result({ items: [] }), server);
  const bridge = new Bridge(ctx, server);
  assert.equal(publicName(server, 'start_duo_session').length <= 64, true);
  assert.equal((await invoke(ctx, publicName(server, 'start_duo_session'))).isError, true);
  assert.deepEqual((await bridge.call('list_duo_agents_and_flows', {}, { signal: new AbortController().signal })).structuredContent.items, []);
});

test('bridge distinguishes authentication, permission and missing-resource failures without echoing server text', async (t) => {
  const ctx = await setup(t);
  let detail;
  remote(ctx, 'get_user', async () => { throw new HarnessError(detail, 'MCP_REQUEST_FAILED'); });
  const bridge = new Bridge(ctx, 'gitlab');
  for (const [status, code] of [['401', 'AUTH_REQUIRED'], ['403', 'ACCESS_DENIED'], ['404', 'NOT_FOUND']]) {
    detail = `HTTP ${status} sensitive-remote-text`;
    await assert.rejects(bridge.call('get_user', {}, { signal: new AbortController().signal }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.remoteRejected, true);
      assert.equal(error.message.includes('sensitive-remote-text'), false);
      return true;
    });
  }
  for (const text of ['Request timed out', 'socket hang up', 'connection closed', 'HTTP 503 unavailable']) {
    detail = text;
    await assert.rejects(bridge.call('get_user', {}, { signal: new AbortController().signal }), (error) => {
      assert.equal(error.remoteRejected, false, text);
      return true;
    });
  }
});

test('native bundle mounts, exposes both skills, and runs a read through the real tool pipeline', async (t) => {
  const ctx = await setup(t);
  await ctx.plugin(Skills);
  ctx.provide('approval', { request: async () => 'rejected' });
  ctx.provide('jobs', { start: () => { throw new Error('unexpected background job'); } });
  const directory = mkdtempSync(join(tmpdir(), 'dap-native-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  remote(ctx, 'get_merge_request', async () => result({ webUrl: MR, diffHeadSha: HEAD,
    diffs: { nodes: [], pageInfo: { hasNextPage: false } },
    notes: { nodes: [], pageInfo: { hasNextPage: false } },
    pipelines: { nodes: [], pageInfo: { hasNextPage: false } },
  }));
  const fiber = ctx.plugin(Plugin, { stateDir: directory });
  await fiber;
  const names = ctx.tools.schemas().map((tool) => tool.name);
  assert.ok(names.includes('gitlab_dap_review'));
  assert.ok(names.includes('gitlab_dap_stop_watch'));
  const skills = await ctx.skills.list();
  assert.deepEqual(skills.map((skill) => skill.name).sort(), ['gitlab-dap-review', 'gitlab-mr-summary']);
  const value = await invoke(ctx, 'gitlab_mr_summary', { mr_url: MR });
  assert.equal(value.isError, false, JSON.stringify(value));
  assert.equal(value.value.mr_url, MR);
  assert.equal(value.value.facets.diffs.pagination_complete, true);
  await fiber.dispose();
  assert.equal(ctx.tools.schemas().some((tool) => tool.name === 'gitlab_dap_review'), false);
});
