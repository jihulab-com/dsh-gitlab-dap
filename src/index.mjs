import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import Schema from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { Bridge } from './bridge.mjs';
import { Coordinator } from './coordinator.mjs';
import { Journal } from './journal.mjs';
import { DapError, originOf, requireValue } from './domain.mjs';

export const name = 'gitlab-dap';
export const inject = ['tools', 'skills', 'jobs', 'approval'];
export const Config = Schema.object({
  serverName: Schema.string().pattern(/^[A-Za-z0-9_-]{1,32}$/u).default('gitlab'),
  instance: Schema.string().default('https://jihulab.com'),
  stateDir: Schema.string().default(join(homedir(), '.local/state/dsh-gitlab-collaboration')),
  maxPages: Schema.number().min(1).max(100).step(1).default(10),
  // Roughly 60k-80k tokens of JSON: leaves room in the model context and limits code sent to the model endpoint.
  maxSummaryBytes: Schema.number().min(1024).max(16777216).step(1).default(262144),
  minPollSeconds: Schema.number().min(1).max(3600).default(5),
});

export function apply(ctx, config) {
  const instance = originOf(config.instance);
  requireValue(instance.pathname === '/', 'INVALID_INSTANCE', 'instance must be an HTTPS origin.');
  config = { ...config, instance: instance.origin };
  const journal = new Journal(config.stateDir);
  const bridge = new Bridge(ctx, config.serverName);
  const coordinator = new Coordinator({
    bridge, journal, config,
    async authorize(reason, exec) {
      requireValue(exec.agent, 'APPROVAL_UNAVAILABLE', 'A live DSH session is required for authorization.');
      const result = await ctx.approval.request({
        agent: exec.agent, toolName: exec.name, callId: exec.callId, reason, signal: exec.signal,
      });
      requireValue(result === 'allowed-once', 'NOT_AUTHORIZED', 'The user did not authorize this action. No remote write was sent.');
    },
  });
  const active = new Map();
  const agents = new Map();
  const recovering = new Set();
  const shutdown = new AbortController();
  const background = new Set();

  function register(toolName, description, parameters, execute) {
    ctx.tools.register(defineTool({
      name: toolName, description, parameters,
      output: {
        schema: { type: 'object', properties: {}, additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute,
    }));
  }

  function startWatch(run, exec) {
    requireValue(exec.agent, 'SESSION_REQUIRED', 'Background observation requires a live DSH session.');
    const key = `${exec.agent.session.id}:${run.run_id}`;
    if (active.has(key)) return { job_id: active.get(key).id, run_id: run.run_id };
    const controller = new AbortController();
    const watchExec = { ...exec, signal: AbortSignal.any([controller.signal, shutdown.signal]) };
    const id = ctx.jobs.start({
      kind: 'gitlab-dap', label: `Observe ${run.mr_url}`, owner: exec.agent.session.id,
      run(job) {
        const done = coordinator.watch(run.run_id, watchExec, (result) => {
          job.updateProgress(result.observation?.status ?? result.state);
          job.append(`${JSON.stringify(result)}\n`);
        }).then((result) => ({ status: 'completed', result: JSON.stringify(result) }),
          (error) => ({ status: controller.signal.aborted || shutdown.signal.aborted ? 'killed' : 'failed',
            detail: error instanceof DapError ? error.message : 'Observation stopped. Query the original workflow to resume.' }))
          .finally(() => { active.delete(key); background.delete(done); });
        background.add(done);
        return { cancel: (reason) => {
          if (!shutdown.signal.aborted && reason !== 'owner disposed' && reason !== 'jobs service disposed') {
            journal.setWatch(run.run_id, run.scope, false);
          }
          controller.abort();
        }, done };
      },
    });
    active.set(key, { id, controller, scope: run.scope, runId: run.run_id });
    return { job_id: id, run_id: run.run_id, semantics: 'Stopping observation does not cancel the remote DAP Flow.' };
  }

  register('gitlab_mr_summary', 'Read MR metadata, paginated patches, notes with discussions, and pipelines. Return sources and coverage for a read-only summary.', {
    mr_url: { type: 'string', required: true },
  }, (args, exec) => coordinator.summary(args.mr_url, exec));
  register('gitlab_dap_check', 'Read the authenticated identity, MR head, project Flow discovery and MCP schemas. Does not start a Flow.', {
    mr_url: { type: 'string', required: true },
  }, (args, exec) => coordinator.check(args.mr_url, exec));
  register('gitlab_dap_review', 'Start one authorized code_review/v1, or recover an existing receipt. DAP can publish comments and consumes credits. A new attempt requires an explicit user request.', {
    mr_url: { type: 'string', required: true }, new_attempt: { type: 'boolean' },
  }, (args, exec) => coordinator.review(args, exec));
  register('gitlab_dap_status', 'Query the original workflow, including its actual text and artifacts. Finished never implies that review passed.', {
    run_id: { type: 'string', required: true },
  }, (args, exec) => coordinator.status(args.run_id, exec));
  register('gitlab_dap_runs', 'List private receipts for the current authenticated GitLab identity. Reuse run_id across chats and restarts.', {}, async (_args, exec) => {
    const identity = await coordinator.identity(exec);
    return { runs: journal.list(identity.scope) };
  });
  register('gitlab_dap_bind', 'Recover a lost start response by binding a verified history candidate to a reserved receipt. Requires user confirmation and never starts a new Flow.', {
    run_id: { type: 'string', required: true }, workflow_id: { type: 'number', required: true },
  }, (args, exec) => coordinator.bind(args, exec));
  register('gitlab_dap_adopt', 'Track an existing session from another chat or client after verifying its exact MR goal and project history. Never starts a Flow.', {
    mr_url: { type: 'string', required: true }, workflow_id: { type: 'number', required: true },
  }, (args, exec) => coordinator.adopt(args, exec));
  register('gitlab_dap_reconcile', 'Close an unbound start_unknown reservation only after independently verified server evidence proves no Flow was created and the user confirms. Empty history alone is insufficient.', {
    run_id: { type: 'string', required: true }, evidence: { type: 'string', required: true },
  }, (args, exec) => coordinator.reconcile(args, exec));
  register('gitlab_dap_input', 'Answer or decide the exact pending DAP request. Refresh status first and pass its pending_key. An approval cannot carry a message.', {
    run_id: { type: 'string', required: true }, pending_key: { type: 'string', required: true },
    decision: { type: 'string', required: true }, message: { type: 'string' },
  }, (args, exec) => coordinator.input(args, exec));
  register('gitlab_dap_watch', 'Observe an existing receipt as a DSH background job. Resumes for its original chat after Host restart. Use job output tools to read progress.', {
    run_id: { type: 'string', required: true },
  }, async (args, exec) => {
    const identity = await coordinator.identity(exec);
    const run = journal.get(args.run_id, identity.scope);
    requireValue(run.workflow_id, 'RECOVERY_REQUIRED', 'Bind the lost start receipt before watching.');
    const result = startWatch(run, exec);
    journal.setWatch(run.run_id, identity.scope, true, exec.agent.session.id);
    return result;
  });
  register('gitlab_dap_stop_watch', 'Stop local observation and automatic restart for a receipt. Does not cancel the remote Flow.', {
    run_id: { type: 'string', required: true },
  }, async (args, exec) => {
    const identity = await coordinator.identity(exec);
    journal.setWatch(args.run_id, identity.scope, false);
    for (const task of active.values()) {
      if (task.runId === args.run_id && task.scope === identity.scope) task.controller.abort();
    }
    return { run_id: args.run_id, local_observation: 'stopped', remote_flow: 'unchanged' };
  });

  for (const skillName of ['gitlab-mr-summary', 'gitlab-dap-review']) {
    const path = fileURLToPath(new URL(`../skills/${skillName}/SKILL.md`, import.meta.url));
    const raw = readFileSync(path, 'utf8');
    const [, frontmatter, content] = raw.split('---\n');
    const description = frontmatter.split('\n').find((line) => line.startsWith('description: ')).slice(13);
    ctx.skills.register({ name: skillName, description, content, path, source: 'bundled',
      resourceBase: { kind: 'directory', path: fileURLToPath(new URL(`../skills/${skillName}/`, import.meta.url)) } });
  }

  async function restore(agent) {
    const sessionId = agent.session.id;
    if (shutdown.signal.aborted || recovering.has(sessionId)) return;
    recovering.add(sessionId);
    try {
      const exec = { agent, signal: shutdown.signal, callId: randomUUID(), name: 'gitlab_dap_watch' };
      const identity = await coordinator.identity(exec);
      for (const run of journal.list(identity.scope)) {
        if (run.active && run.watch && run.workflow_id && run.watch_session === sessionId) startWatch(run, exec);
      }
    } catch {
      // Reconnection or the next explicit status/watch call can resume; never start a replacement Flow.
    } finally { recovering.delete(sessionId); }
  }

  function restoreLater(agent) {
    const pending = restore(agent).finally(() => background.delete(pending));
    background.add(pending);
  }
  ctx.on('agent/created', ({ agent }) => { agents.set(agent.session.id, agent); restoreLater(agent); });
  ctx.on('agent/disposed', ({ agent }) => { agents.delete(agent.session.id); });
  ctx.on('tools/change', () => { for (const agent of agents.values()) restoreLater(agent); });
  ctx.effect(() => async () => {
    shutdown.abort();
    for (const task of active.values()) task.controller.abort();
    await Promise.allSettled([...background]);
    journal.close();
  });
}
