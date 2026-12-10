# Dispatch and recovery

The plugin journal stores no token, full prompt, patch, raw tool output or input text. SQLite transactions prevent two local callers sharing the same journal from receiving permission to dispatch the same MR concurrently. It is a client-side safeguard, not an authorization service, and intentionally favors avoiding duplicate writes over automatic retry.

## Stable location and identity

Use the same configured `stateDir` (default `~/.local/state/dsh-gitlab-collaboration`), connection name and GitLab identity across chats. `scope` is derived from the instance, connection name and verified GitLab user ID. Token rotation does not change it; switching accounts produces a separate scope. Do not create a fresh state directory to evade an outstanding reservation, share the SQLite file over a network filesystem, or sync it between active devices. Other clients and devices can still start sessions; this plugin does not promise global exactly-once behavior.

## Plugin operations

| Tool | Use |
| --- | --- |
| `gitlab_dap_runs` | List local receipts for the current GitLab identity. Reuse `run_id` across chats and restarts. |
| `gitlab_dap_status` | Query the receipt's original workflow, or list history candidates for `start_unknown`. |
| `gitlab_dap_review` | Reserve and start once after DSH approval. A repeated request returns the existing receipt. |
| `gitlab_dap_adopt` | Take over a workflow that exists in remote history but has no local receipt. |
| `gitlab_dap_bind` | Bind a `start_unknown` placeholder to a verified history candidate. The user confirms the association. |
| `gitlab_dap_reconcile` | Close a placeholder only with independent server evidence and explicit confirmation that no session was created. |
| `gitlab_dap_input` | Submit one answer, approval or rejection for the latest `pending_key`. |
| `gitlab_dap_watch` / `gitlab_dap_stop_watch` | Start or stop local observation across Host restarts. The remote Flow continues. |

Only after a previous run is `finished`, `failed`, `stopped` or reliably not created, and the user has requested another review, pass `new_attempt: true`. A finished receipt remains in history. A changed head does not bypass an active reservation.

## Recovery decisions

- Saved workflow ID: query that exact workflow and continue it. A 401/403/404 or connection failure is not proof that it disappeared and does not authorize a new run. Restore access on the existing connection; do not request tokens in chat.
- Workflow ID without a local receipt: establish the instance and account first, then use `gitlab_dap_adopt`. Never try the same ID against multiple instances or fall back to JiHuLab.
- Uncertain start without ID (`start_unknown`): inspect all history candidates. Match the MR (its `source_merge_requests` link or full URL goal), project, Flow, time and session link. A truncated goal or multiple candidates requires checking GitLab or user selection. Bind only a verified match with `gitlab_dap_bind`.
- No match: retain `start_unknown`. An empty list never releases the reservation; it can reflect eventual consistency or a different identity. Never supply an empty history list as the only evidence for `gitlab_dap_reconcile`.
- `input_unknown`: query the original session and use its web page if necessary. Do not resend.
- `input_rejected`: nothing was applied. Wait for the stated condition (such as the previous CI job ending), refresh status, then submit again with the user's approval.
- Failed Flow: show its failure and actual job/session link. A missing job link may mean it ran without a CI job; do not fabricate one.
- Broken local state: preserve the file and returned IDs. Unknown journal versions fail closed. Use GitLab's read-only lookup to recover.

## WorkBuddy receipts

`src/migrate.mjs` imports WorkBuddy `gitlab-collaboration` 0.3.1 JSON-payload receipts (journal schema v1). 0.3.2 uses the same schema.

Stop old-client writes first. Get the current GitLab user ID from `gitlab_dap_check` and confirm the legacy scope belongs to that account. Then run this in the plugin directory, replacing the example scope and ID:

```sh
node src/migrate.mjs \
  --source "$HOME/.workbuddy/gitlab-collaboration-state/sessions.sqlite3" \
  --state-dir "$HOME/.local/state/dsh-gitlab-collaboration" \
  --legacy-scope 'https://jihulab.com:user-42' \
  --instance https://jihulab.com --server-name gitlab --user-id 42
```

The migration only reads the source, makes no remote calls and copies no OAuth credentials. It imports run IDs, workflow IDs, heads and unresolved reservations in one transaction: a repeat run imports nothing twice, and a conflict rolls back the whole batch. Imported workflows with old input digests require further input through GitLab because the old digest recipe is not fixed.
