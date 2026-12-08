import { setTimeout as delay } from 'node:timers/promises';
import {
  DapError, FLOW, RUNNING, WAITING, TERMINAL, decode, fingerprint,
  mergeRequest, originOf, requireValue, workflow,
} from './domain.mjs';

export class Coordinator {
  constructor({ bridge, journal, config, authorize }) {
    Object.assign(this, { bridge, journal, config, authorize });
  }

  async identity(exec) {
    const { data } = decode(await this.bridge.call('get_user', { me: true }, exec));
    requireValue(Number.isSafeInteger(data.id) && data.id > 0 &&
      originOf(data.web_url).origin === this.config.instance,
    'IDENTITY_MISMATCH', 'The authenticated identity does not match the configured instance.');
    return {
      user_id: String(data.id),
      scope: fingerprint([this.config.instance, this.config.serverName, String(data.id)]),
    };
  }

  async target(url, exec) {
    const target = mergeRequest(url, this.config.instance);
    const { data: mr } = decode(await this.bridge.call('get_merge_request', { url: target.url }, exec));
    const actualUrl = mr.webUrl ?? mr.web_url;
    requireValue(actualUrl && mergeRequest(actualUrl, this.config.instance).url === target.url,
      'MR_MISMATCH', 'GitLab returned a different merge request.');
    let head = mr.diffHeadSha ?? mr.sha ?? mr.diff_refs?.head_sha;
    if (!head) {
      const { data } = decode(await this.bridge.call('get_commit', {
        project_id: target.project, commit_sha: `refs/merge-requests/${target.iid}/head`,
      }, exec));
      head = data.sha;
    }
    requireValue(typeof head === 'string' && /^[a-f0-9]{40,64}$/u.test(head), 'HEAD_MISSING', 'Cannot resolve the MR head revision.');
    return { ...target, head, title: mr.title ?? '', mr };
  }

  async pages(raw, args, key, exec) {
    const items = [];
    const cursors = new Set();
    let after;
    for (let page = 0; page < this.config.maxPages; page++) {
      const { data } = decode(await this.bridge.call(raw, { ...args, first: 100, ...(after ? { after } : {}) }, exec));
      requireValue(Array.isArray(data[key]) && typeof data.pageInfo?.hasNextPage === 'boolean',
        'MCP_CONTRACT', `${raw} did not return a paginated ${key} connection.`);
      items.push(...data[key]);
      if (!data.pageInfo.hasNextPage) return { items, complete: true };
      after = data.pageInfo.endCursor;
      requireValue(typeof after === 'string' && after && !cursors.has(after), 'PAGINATION', 'Missing or repeated pagination cursor.');
      cursors.add(after);
    }
    return { items, complete: false };
  }

  async capabilities(project, exec) {
    const required = {
      start_duo_session: ['project_id', 'flow', 'goal'],
      get_duo_session: ['workflow_id'],
      list_duo_sessions: ['project_id', 'first', 'after'],
      send_duo_session_input: ['workflow_id', 'human_approval', 'human_message'],
    };
    const schemas = {};
    for (const [name, fields] of Object.entries(required)) {
      schemas[name] = this.bridge.schema(name, exec);
      requireValue(fields.every((field) => schemas[name].parameters?.properties?.[field]),
        'UNSUPPORTED_SCHEMA', `${name} does not match the supported GitLab MCP contract.`);
    }
    const available = await this.pages('list_duo_agents_and_flows', { project_id: project }, 'items', exec);
    requireValue(available.complete, 'INCOMPLETE_DISCOVERY', 'Flow discovery is incomplete. Increase maxPages before starting.');
    const reference = available.items.some((item) => item.workflow_definition === FLOW && item.can_start_session === true);
    const start = schemas.start_duo_session;
    const contractReference = start.parameters.properties.flow.enum?.includes(FLOW) ||
      String(start.parameters.properties.goal.description ?? '').includes(FLOW);
    requireValue(reference || contractReference, 'FLOW_UNVERIFIED', 'The discovered tools do not advertise code_review/v1. Do not infer it from a display name.');
    return {
      flow: FLOW, project_eligibility: reference ? 'advertised' : 'checked_by_server_on_start',
      schema_hash: fingerprint(schemas), discovery: available.items,
    };
  }

  async check(url, exec) {
    const identity = await this.identity(exec);
    const target = await this.target(url, exec);
    const capabilities = await this.capabilities(target.project, exec);
    let server = null;
    try {
      ({ data: server } = decode(await this.bridge.call('get_server_version', {}, exec)));
    } catch (error) {
      // JiHuLab's MCP does not expose get_server_version. The version is informational only.
      if (error.code !== 'MISSING_TOOL') throw error;
    }
    return { instance: this.config.instance, identity, target, capabilities, server,
      ...(server ? {} : { server_version: 'not_exposed_by_mcp' }) };
  }

  // GitLab returns the MR iid as the code_review/v1 goal and links the MR in source_merge_requests.
  // An exact MR URL goal (or a truncated prefix of it) is still accepted for other server versions.
  matches(item, target) {
    if (item?.flow !== FLOW) return false;
    const sources = Array.isArray(item.source_merge_requests) ? item.source_merge_requests : [];
    if (sources.some((mr) => {
      try { return mergeRequest(mr?.url, this.config.instance).url === target.url; } catch { return false; }
    })) return true;
    const goal = item.goal;
    return typeof goal === 'string' &&
      (goal === target.url || (goal.endsWith('...') && target.url.startsWith(goal.slice(0, -3))));
  }

  async history(target, exec) {
    const history = await this.pages('list_duo_sessions', { project_id: target.project }, 'sessions', exec);
    requireValue(history.complete, 'INCOMPLETE_HISTORY', 'Session history is incomplete. Do not start until recovery checks cover every page.');
    return history.items.filter((item) => this.matches(item, target));
  }

  async review({ mr_url, new_attempt = false }, exec) {
    const identity = await this.identity(exec);
    const target = await this.target(mr_url, exec);
    const old = this.journal.latest(identity.scope, target.url);
    if (old && (old.active || !new_attempt)) {
      const result = await (old.workflow_id ? this.status(old.run_id, exec) : this.recover(old.run_id, exec));
      return { ...result, current_head: target.head, revision_changed: old.head !== target.head };
    }
    const capabilities = await this.capabilities(target.project, exec);
    const candidates = (await this.history(target, exec)).filter((item) => !TERMINAL.has(item.status));
    if (candidates.length) return { state: 'recovery_required', candidates, target: target.url };
    const action = `${new_attempt ? 'Start a new attempt of' : 'Start'} ${FLOW} for ${target.url}\n` +
      `Head snapshot: ${target.head}\nAccount: ${identity.user_id} on ${this.config.instance}\n` +
      'This runs a real DAP CI job, may publish review comments, and consumes GitLab credits. ' +
      'GitLab checks project eligibility at start. The API cannot atomically pin the MR head.';
    await this.authorize(action, exec);
    const current = await this.identity(exec);
    requireValue(current.scope === identity.scope, 'IDENTITY_CHANGED', 'Account changed after authorization.');
    const refreshed = await this.target(target.url, exec);
    requireValue(refreshed.head === target.head, 'HEAD_CHANGED', 'MR head changed after authorization. Inspect and authorize the new revision.');
    // Repeat the remote check after a potentially long human approval wait.
    const recent = (await this.history(target, exec)).filter((item) => !TERMINAL.has(item.status));
    if (recent.length) return { state: 'recovery_required', candidates: recent, target: target.url };
    exec.signal.throwIfAborted();
    const reserved = this.journal.reserve({
      ...identity, instance: this.config.instance, project: target.project, mr_url: target.url,
      head: target.head, flow: FLOW, source_session: exec.agent?.session.id ?? 'local_label:unbound',
      authorization_ref: `dsh-approval:${exec.callId}`,
    }, new_attempt);
    if (!reserved.may_start) return { state: 'existing', run: reserved.run };
    let observation;
    try {
      observation = workflow(await this.bridge.call('start_duo_session', {
        project_id: target.project, flow: FLOW, goal: target.url,
      }, exec, true), this.config.instance);
      const run = this.journal.bind(reserved.run.run_id, identity.scope, observation);
      return { state: 'started', run, observation, capabilities };
    } catch (error) {
      return { state: observation ? 'receipt_write_failed' : 'start_unknown', run: reserved.run,
        ...(observation ? { observation } : {}), error: error.code ?? 'TRANSPORT_ERROR',
        recovery: 'Query this run. A lost response or an empty history page never authorizes a second start.' };
    }
  }

  async status(runId, exec) {
    const identity = await this.identity(exec);
    const run = this.journal.get(runId, identity.scope);
    if (!run.workflow_id) return this.recover(runId, exec);
    const observation = workflow(await this.bridge.call('get_duo_session', { workflow_id: run.workflow_id }, exec), this.config.instance);
    return { run: this.journal.observe(runId, identity.scope, observation), observation };
  }

  async recover(runId, exec) {
    const identity = await this.identity(exec);
    const run = this.journal.get(runId, identity.scope);
    if (!run.active && !run.workflow_id) return { state: run.status, run };
    if (run.workflow_id) return this.status(runId, exec);
    const candidates = (await this.history({ project: run.project, url: run.mr_url }, exec)).filter((item) =>
      Number.isFinite(Date.parse(item.created_at)) && Date.parse(item.created_at) >= Date.parse(run.created_at) - 5000);
    // History goals can be truncated and contain no launch nonce. Never auto-bind a guessed match.
    return { state: 'start_unknown', run, candidates,
      recovery: 'Use gitlab_dap_bind after verifying a candidate in GitLab. Empty or ambiguous history does not release this reservation.' };
  }

  async bind({ run_id, workflow_id }, exec) {
    const identity = await this.identity(exec);
    const run = this.journal.get(run_id, identity.scope);
    const candidates = await this.history({ project: run.project, url: run.mr_url }, exec);
    const candidate = candidates.find((item) => item.id === workflow_id);
    requireValue(candidate && Date.parse(candidate.created_at) >= Date.parse(run.created_at) - 5000,
      'RECOVERY_MISMATCH', 'Candidate does not match the exact MR, flow, project, and launch time. Verify it in GitLab.');
    await this.authorize(`Bind receipt ${run_id} for ${run.mr_url} to existing workflow ${workflow_id} (${candidate.web_url}). No new Flow is started.`, exec);
    requireValue((await this.identity(exec)).scope === identity.scope, 'IDENTITY_CHANGED', 'Account changed after authorization.');
    const observation = workflow(await this.bridge.call('get_duo_session', { workflow_id }, exec), this.config.instance);
    requireValue(observation.workflow_id === workflow_id, 'WORKFLOW_MISMATCH', 'Candidate response returned a different ID.');
    return { run: this.journal.bind(run_id, identity.scope, observation), observation };
  }

  async adopt({ mr_url, workflow_id }, exec) {
    const identity = await this.identity(exec);
    const target = await this.target(mr_url, exec);
    const existing = this.journal.findWorkflow(identity.scope, workflow_id);
    if (existing) {
      requireValue(existing.mr_url === target.url, 'RECOVERY_MISMATCH', 'That workflow is bound to a different MR.');
      return this.status(existing.run_id, exec);
    }
    const candidate = (await this.history(target, exec)).find((item) => item.id === workflow_id);
    requireValue(candidate, 'RECOVERY_MISMATCH', 'No exact matching session exists in this account and project history.');
    await this.authorize(`Track existing ${FLOW} session ${workflow_id} for ${target.url}. No new Flow is started.`, exec);
    requireValue((await this.identity(exec)).scope === identity.scope, 'IDENTITY_CHANGED', 'Account changed after authorization.');
    const observation = workflow(await this.bridge.call('get_duo_session', { workflow_id }, exec), this.config.instance);
    requireValue(observation.workflow_id === workflow_id, 'WORKFLOW_MISMATCH', 'Candidate response returned a different ID.');
    const { run } = this.journal.reserve({ ...identity, instance: this.config.instance, project: target.project,
      mr_url: target.url, head: target.head, flow: FLOW, source_session: exec.agent?.session.id ?? 'local_label:unbound',
      authorization_ref: `dsh-adoption:${exec.callId}` }, true);
    requireValue(run.workflow_id === workflow_id || !run.workflow_id, 'WORKFLOW_MISMATCH', 'An active receipt already tracks another workflow.');
    requireValue(run.authorization_ref.startsWith('dsh-adoption:') || run.workflow_id === workflow_id,
      'RECOVERY_REQUIRED', 'A launch is unresolved. Bind its existing receipt instead.');
    return { run: this.journal.bind(run.run_id, identity.scope, observation), observation };
  }

  async reconcile({ run_id, evidence }, exec) {
    const identity = await this.identity(exec);
    const run = this.journal.get(run_id, identity.scope);
    requireValue(run.active && !run.workflow_id && run.status === 'start_unknown',
      'RECONCILIATION_STATE', 'Only an uncertain unbound launch can be reconciled.');
    requireValue(typeof evidence === 'string' && evidence.trim().length >= 20 && evidence.length <= 2000,
      'RECONCILIATION_EVIDENCE', 'Provide independently verified server evidence that the Flow was not created. An empty history list is insufficient.');
    const candidates = await this.history({ project: run.project, url: run.mr_url }, exec);
    requireValue(!candidates.some((item) => Date.parse(item.created_at) >= Date.parse(run.created_at) - 5000),
      'RECOVERY_REQUIRED', 'A possible remote session exists. Reconcile its identity instead of releasing this reservation.');
    await this.authorize(`Confirm that the launch for ${run.mr_url} was NOT created.\nEvidence: ${evidence}\n` +
      'An empty history list alone is not proof. This closes the local reservation and permits a separately authorized new attempt. It does not cancel a remote Flow.', exec);
    requireValue((await this.identity(exec)).scope === identity.scope, 'IDENTITY_CHANGED', 'Account changed after authorization.');
    return { run: this.journal.closeUnstarted(run_id, identity.scope, `dsh-reconciliation:${exec.callId}:${fingerprint(evidence)}`) };
  }

  async input({ run_id, pending_key, decision, message }, exec) {
    const { run, observation } = await this.status(run_id, exec);
    requireValue(observation && WAITING.has(observation.status) && observation.pending_key === pending_key,
      'STALE_INPUT', 'Refresh the pending request before submitting input.');
    requireValue(['answer', 'approve', 'reject'].includes(decision), 'INVALID_INPUT', 'Choose answer, approve, or reject.');
    requireValue(observation.status === 'input_required' ? decision === 'answer' : decision !== 'answer',
      'INVALID_INPUT', 'Decision does not match the remote waiting state.');
    requireValue(decision !== 'approve' || message === undefined, 'INVALID_INPUT', 'Approval cannot include human_message.');
    requireValue(decision !== 'answer' || (typeof message === 'string' && message.trim()),
      'INVALID_INPUT', 'An answer requires a non-empty message.');
    const maxLength = this.bridge.schema('send_duo_session_input', exec).parameters.properties.human_message.maxLength ?? 2000;
    requireValue(message === undefined || (typeof message === 'string' && [...message].length <= maxLength),
      'INVALID_INPUT', `Message must be at most ${maxLength} characters.`);
    await this.authorize(`${decision} for ${run.web_url}\nPending request:\n${observation.text}\n` +
      `Response: ${message ?? decision}\nRejecting approval does not cancel the remote Flow.`, exec);
    const fresh = await this.status(run_id, exec);
    requireValue(fresh.observation?.pending_key === pending_key, 'STALE_INPUT', 'Pending request changed during authorization.');
    requireValue(this.journal.reserveInput(run_id, run.scope, pending_key), 'INPUT_ALREADY_SENT',
      'This prompt was already submitted or its response was lost. Check the original session; do not resend.');
    const args = { workflow_id: run.workflow_id, human_approval: decision === 'approve',
      ...(message !== undefined ? { human_message: message } : {}) };
    try {
      const result = workflow(await this.bridge.call('send_duo_session_input', args, exec, true), this.config.instance);
      this.journal.observe(run_id, run.scope, result);
      this.journal.inputSent(run_id, pending_key);
      return { state: 'input_sent', run: this.journal.get(run_id, run.scope), observation: result };
    } catch (error) {
      if (await this.inputStillPending(error, run_id, pending_key, exec)) {
        this.journal.rejectInput(run_id, run.scope, pending_key);
        return { state: 'input_rejected', run: this.journal.get(run_id, run.scope), error: error.code,
          recovery: 'GitLab answered with an error and the same request is still pending, so nothing was applied. ' +
            'If it waits for the previous CI job, wait for that job to end, then submit again; the user approves each attempt.' };
      }
      return { state: 'input_unknown', run, error: error.code ?? 'TRANSPORT_ERROR',
        recovery: 'Query the original workflow. Do not automatically resend this input.' };
    }
  }

  // An input counts as not applied only when GitLab itself answered with an error (not a timeout
  // or a lost connection) and a fresh read still shows the exact same pending request.
  async inputStillPending(error, runId, pendingKey, exec) {
    if (!(error instanceof DapError) || error.remoteRejected !== true) return false;
    try {
      const { observation } = await this.status(runId, exec);
      return observation?.pending_key === pendingKey && WAITING.has(observation.status);
    } catch { return false; }
  }

  async summary(url, exec) {
    const target = await this.target(url, exec);
    const facets = {};
    let bytes = Buffer.byteLength(JSON.stringify(target.mr));
    for (const facet of ['diffs', 'notes', 'pipelines']) {
      const pages = [];
      let after;
      let complete = false;
      const seen = new Set();
      for (let page = 0; page < this.config.maxPages; page++) {
        const { data } = decode(await this.bridge.call('get_merge_request', {
          url: target.url, include: [facet], ...(facet === 'diffs' ? { detail: 'full_patch' } : {}),
          [`${facet}_first`]: 100, ...(after ? { [`${facet}_after`]: after } : {}),
        }, exec));
        bytes += Buffer.byteLength(JSON.stringify(data));
        if (bytes > this.config.maxSummaryBytes) break;
        pages.push(data);
        const connection = data[facet];
        const info = connection?.pageInfo;
        if (!info || typeof info.hasNextPage !== 'boolean') break;
        if (!info.hasNextPage) { complete = true; break; }
        after = info.endCursor;
        if (typeof after !== 'string' || !after || seen.has(after)) break;
        seen.add(after);
      }
      facets[facet] = { pages, pagination_complete: complete,
        byte_limit_reached: bytes > this.config.maxSummaryBytes,
        coverage: 'Server patch truncation flags and nested discussion-note pagination still apply.' };
    }
    const after = await this.target(url, exec);
    return { mr_url: target.url, head_before: target.head, head_after: after.head,
      revision_changed: target.head !== after.head, mr: target.mr, facets,
      instruction: 'Summarize these observed records with original links. State every pagination or patch coverage limit. Do not infer a review verdict.' };
  }

  async watch(runId, exec, publish, interval = delay) {
    for (;;) {
      exec.signal.throwIfAborted();
      const result = await this.status(runId, exec);
      publish(result);
      if (!result.observation || !RUNNING.has(result.observation.status)) return result;
      await interval(Math.max(this.config.minPollSeconds, result.observation.poll_after_seconds) * 1000,
        undefined, { signal: exec.signal });
    }
  }
}
