import { createHash, randomUUID } from 'node:crypto';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { DapError, fingerprint, READ_TOOLS, requireValue } from './domain.mjs';

const TRANSIENT = /abort|cancel|timed? ?out|ECONN|EPIPE|ETIMEDOUT|EAI_AGAIN|socket|network|disconnect|closed|fetch failed|transport|unavailable|\b50[234]\b/iu;

export function publicName(server, raw) {
  const joined = `mcp__${server}__${raw}`;
  if (joined.length <= 64) return joined;
  return `${joined.slice(0, 51)}_${createHash('sha256').update(`${server}\0${raw}`).digest('hex').slice(0, 12)}`;
}

export class Bridge {
  constructor(ctx, server) {
    this.ctx = ctx;
    this.server = server;
    this.pipeline = new ToolExecutionPipeline(ctx);
    this.permits = new Map();
    this.readNames = new Set([...READ_TOOLS].map((raw) => publicName(server, raw)));
    ctx.tools.guard((exec) => {
      if (!exec.name.startsWith(`mcp__${server}__`)) return;
      if (this.readNames.has(exec.name)) return;
      const permit = this.permits.get(exec.parent);
      if (permit && permit.name === exec.name && permit.args === fingerprint(exec.arguments) && !permit.used) {
        permit.used = true;
        return;
      }
      return 'Use gitlab_dap_review or gitlab_dap_input. Direct MCP writes are disabled by this profile.';
    });
  }

  schema(raw, exec) {
    const schema = this.ctx.tools.schemas(exec?.agent).find((tool) => tool.name === publicName(this.server, raw));
    requireValue(schema, 'MISSING_TOOL', `Connection ${this.server} does not expose ${raw}. Check OAuth and enabled toolsets.`);
    return schema;
  }

  async call(raw, args, exec, write = false) {
    exec.signal.throwIfAborted();
    const schema = this.schema(raw, exec);
    const parent = Symbol('gitlab-dap-internal');
    if (write) this.permits.set(parent, { name: schema.name, args: fingerprint(args), used: false });
    try {
      const prepared = await this.pipeline.prepare({
        name: schema.name, arguments: args, callId: randomUUID(), parent,
        agent: exec.agent, signal: exec.signal,
      });
      const outcome = prepared.kind === 'dispatch' ? await this.pipeline.dispatch(prepared.exec) : prepared;
      const result = await this.pipeline.complete(prepared.exec, outcome);
      if (result.isError) {
        const rawCode = result.error?.code ?? 'MCP_FAILED';
        let code = rawCode;
        const message = result.error?.message ?? '';
        if (/\b401\b|unauthenticated|invalid[_ ]token/iu.test(message)) code = 'AUTH_REQUIRED';
        else if (/\b403\b|forbidden|unauthorized|insufficient[_ ]scope|insufficient permissions/iu.test(message)) code = 'ACCESS_DENIED';
        else if (/\b404\b|not found/iu.test(message)) code = 'NOT_FOUND';
        // DSH redacts transport credentials; don't persist or echo raw server errors here.
        const error = new DapError(code, 'GitLab MCP call failed. Check authentication, permissions, or the original session; do not replay writes.');
        // A timeout, abort or broken connection leaves the remote outcome unknown. Anything else
        // is an error answer from the server, which callers may treat as "not applied".
        error.remoteRejected = !exec.signal.aborted && !TRANSIENT.test(`${rawCode} ${message}`);
        throw error;
      }
      for (const context of result.additionalContexts ?? []) exec.deferContext?.(context);
      return result.value;
    } finally { this.permits.delete(parent); }
  }
}
