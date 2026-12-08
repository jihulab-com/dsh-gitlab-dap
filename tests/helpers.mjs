import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal.mjs';
import { Coordinator } from '../src/coordinator.mjs';

export const MR = 'https://jihulab.com/group/project/-/merge_requests/7';
export const HEAD = 'a'.repeat(40);
export const SESSION = 'https://jihulab.com/group/project/-/automate/agent-sessions/123';
export const result = (data, text = JSON.stringify(data)) => ({ structuredContent: data, content: [{ type: 'text', text }] });
// list_duo_sessions items as GitLab returns them: the goal is the MR iid and the MR is linked separately.
export const observed = (id, extra = {}, mrUrl = MR) => ({
  id, status: 'running', goal: mrUrl.split('/').pop(), flow: 'code_review/v1', web_url: SESSION,
  created_at: new Date().toISOString(),
  source_merge_requests: [{ id: 'gid://gitlab/MergeRequest/1', iid: Number(mrUrl.split('/').pop()), title: 'Example MR', url: mrUrl }],
  source_work_items: [], ...extra,
});
export const session = (status = 'running', text = 'Working', extra = {}) => result({
  workflow_id: 123, status, web_url: SESSION, poll_after_seconds: 7, ...extra,
}, text);

export function schema(raw) {
  const fields = {
    start_duo_session: { project_id: {}, flow: { type: 'string' }, goal: { description: 'code_review/v1 accepts an MR URL' } },
    get_duo_session: { workflow_id: {} },
    list_duo_sessions: { project_id: {}, first: {}, after: {} },
    send_duo_session_input: { workflow_id: {}, human_approval: {}, human_message: { maxLength: 2000 } },
  };
  return { name: `mcp__gitlab__${raw}`, parameters: { type: 'object', properties: fields[raw] ?? {} } };
}

export function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-dap-test-'));
  const journal = new Journal(directory);
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const calls = [];
  const state = { head: HEAD, user: 42, status: session(), history: [], approvals: 0 };
  const handlers = {
    get_user: () => result({ id: state.user, web_url: `https://jihulab.com/user${state.user}` }),
    get_server_version: () => result({ version: 'test-version', revision: HEAD }),
    get_merge_request: () => result({ webUrl: MR, title: 'Example MR', diffHeadSha: state.head }),
    get_commit: () => result({ sha: state.head }),
    list_duo_agents_and_flows: () => result({ items: [], pageInfo: { hasNextPage: false } }),
    list_duo_sessions: () => result({ sessions: state.history, pageInfo: { hasNextPage: false } }),
    start_duo_session: () => session('created'),
    get_duo_session: () => state.status,
    send_duo_session_input: () => session('running'),
    ...overrides,
  };
  const bridge = {
    schema,
    async call(raw, args, exec, write = false) {
      calls.push({ raw, args, write });
      exec.signal.throwIfAborted();
      return handlers[raw](args, exec);
    },
  };
  const config = { serverName: 'gitlab', instance: 'https://jihulab.com', maxPages: 3, minPollSeconds: 1 };
  const coordinator = new Coordinator({ bridge, journal, config, authorize: async () => { state.approvals++; } });
  const exec = { signal: new AbortController().signal, callId: 'test-call', agent: { session: { id: 'session-a' } } };
  return { coordinator, bridge, journal, state, calls, handlers, exec, directory };
}
