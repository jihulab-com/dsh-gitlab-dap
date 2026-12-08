import { createHash } from 'node:crypto';
import { HarnessError } from '@deepseek-ai/dsh-llm';

export const FLOW = 'code_review/v1';
export const TERMINAL = new Set(['finished', 'failed', 'stopped']);
export const RUNNING = new Set(['created', 'running']);
export const WAITING = new Set(['input_required', 'plan_approval_required', 'tool_call_approval_required']);
export const READ_TOOLS = new Set([
  'get_user', 'get_server_version', 'get_merge_request', 'get_commit',
  'list_duo_agents_and_flows', 'list_duo_sessions', 'get_duo_session',
]);

export class DapError extends HarnessError {
  constructor(code, message) {
    super(message, code);
    this.name = 'DapError';
  }
}

export function requireValue(condition, code, message) {
  if (!condition) throw new DapError(code, message);
}

export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function originOf(value) {
  const url = new URL(value);
  requireValue(url.protocol === 'https:' && !url.username && !url.password &&
    !url.search && !url.hash, 'INVALID_URL', 'Use an HTTPS URL without credentials, query, or fragment.');
  return url;
}

export function mergeRequest(value, instance) {
  const url = originOf(value);
  requireValue(url.origin === originOf(instance).origin, 'WRONG_INSTANCE', 'MR belongs to a different GitLab instance.');
  const match = url.pathname.match(/^\/(.+)\/-\/merge_requests\/([1-9][0-9]*)\/?$/u);
  requireValue(match && !match[1].includes('%') && !match[1].includes('//'), 'INVALID_MR', 'Provide a full merge request URL.');
  return { url: `${url.origin}/${match[1]}/-/merge_requests/${match[2]}`, project: match[1], iid: Number(match[2]) };
}

export function decode(result) {
  requireValue(result && typeof result === 'object' && !result.isError,
    'MCP_ERROR', 'GitLab MCP returned an error. Check the connection and permissions; do not retry a write.');
  const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  let data = result.structuredContent;
  if (!data) {
    try { data = JSON.parse(text); } catch { /* Text-only results cannot supply machine identities. */ }
  }
  requireValue(data && typeof data === 'object', 'MCP_CONTRACT', 'MCP response has no structured object.');
  return { data, text };
}

export function workflow(result, instance) {
  const { data, text } = decode(result);
  requireValue(Number.isSafeInteger(data.workflow_id) && data.workflow_id > 0 && typeof data.status === 'string',
    'MCP_CONTRACT', 'Session response is missing workflow_id or status.');
  const url = originOf(data.web_url);
  requireValue(url.origin === originOf(instance).origin, 'WRONG_INSTANCE', 'Session URL belongs to another instance.');
  const artifacts = ['created_notes', 'created_merge_requests', 'created_work_items'].flatMap((key) =>
    (data[key] ?? []).flatMap((item) => {
      try {
        const link = new URL(item.url);
        return link.origin === url.origin && !link.username && !link.password
          ? [{ kind: key, url: item.url }] : [];
      } catch { return []; }
    }));
  const pendingKey = WAITING.has(data.status) && text.trim()
    ? fingerprint([data.workflow_id, data.status, data.request_id ?? data.checkpoint_id ?? null, text]) : null;
  let jobUrl = null;
  if (typeof data.job_url === 'string') {
    try { if (originOf(data.job_url).origin === url.origin) jobUrl = data.job_url; } catch { /* Ignore invalid artifact links. */ }
  }
  return {
    workflow_id: data.workflow_id, status: data.status, web_url: url.href,
    text, artifacts, artifacts_truncated: data.artifacts_truncated ?? [],
    job_url: jobUrl, failure_reason: typeof data.failure_reason === 'string' ? data.failure_reason : null,
    pending_key: pendingKey,
    poll_after_seconds: Number.isFinite(data.poll_after_seconds) && data.poll_after_seconds > 0
      ? Math.ceil(data.poll_after_seconds) : 30,
    outcome: TERMINAL.has(data.status) ? 'terminal' : RUNNING.has(data.status) ? 'running'
      : WAITING.has(data.status) ? 'waiting' : 'manual',
    review_verdict: 'not_inferred',
  };
}
