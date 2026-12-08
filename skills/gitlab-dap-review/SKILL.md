---
name: gitlab-dap-review
description: Check GitLab Duo flow capability, start an authorized code_review/v1 review for an MR URL, and track or recover the same workflow through completion, failure, input, or approval. Use for DAP review delegation and session recovery, not for a read-only MR summary or automatic approval of a pending action.
---

# GitLab DAP review

Use only the plugin tools below. Do not call the raw MCP write tools or change profiles to bypass the plugin guard. A workflow ID alone does not identify its instance: recover it from the receipt (`gitlab_dap_runs`) or ask the user. Missing DAP tools must not disable an otherwise available read-only MR summary. Read [the MCP contract](references/mcp-contract.md) for status and failure handling and [recovery](references/recovery.md) before recovering a session. This skill delegates a real task, which may consume GitLab credits and publish review comments. Flow execution may also write commits or create MRs. It is not a local dry run.

## Establish the target and authorization

1. Call `gitlab_dap_check` with the full MR URL. Show the instance, project, MR, current head, GitLab account, capability result and schema hash. If it reports `project_eligibility: checked_by_server_on_start`, say that native eligibility has not been established by the read-only listing and GitLab will enforce it on start.
1. A display name does not establish a Flow reference. A denial or missing capability is a blocker, not a reason to try a different identity or Flow. Stop with the evidence.
1. Present `code_review/v1`, anticipated comments, credits and any other reported side effects. A request to install or configure this plugin is not authorization to review an unspecified MR.

## Start once

1. Call `gitlab_dap_review` when the user requests this concrete review. The plugin re-reads the MR head, checks the journal and every page of session history, and asks for authorization through DSH approval. Without an interactive approval channel it refuses to start.
1. Immediately return the receipt's `run_id`, `workflow_id` and session link. A repeated request returns the existing receipt instead of starting again.
1. A lost start response stays `start_unknown`, not failed-to-start. Never retry automatically; follow [recovery](references/recovery.md). The API exposes no idempotency key or atomic head guard: the journal prevents local repeat dispatch, not server-wide exactly-once execution or revision pinning.
1. Only set `new_attempt: true` after the previous task ended and the user explicitly requested another attempt.

## Follow the same session

Use `gitlab_dap_watch` to observe the same workflow through DSH jobs, or `gitlab_dap_status` for one read. The plugin respects `poll_after_seconds` and stops polling on waiting, terminal or unknown states. Whether a background result is shown or wakes an idle agent depends on the DSH client; closing DSH does not cancel the remote Flow. In a new chat, use `gitlab_dap_runs` to recover the original receipt.

- `created` / `running`: report progress and keep watching.
- `input_required`: show the exact question. Pass the latest `pending_key` to `gitlab_dap_input` with `answer` and the user's message.
- `plan_approval_required` / `tool_call_approval_required`: show the proposed action, affected resources and impact. Obtain a decision for this particular pending action, then use `approve` (no message) or `reject` (optional feedback). Rejection resumes execution; it is not cancellation.
- `paused`: link the session for resumption in the GitLab UI. Do not invent a resume/cancel tool.
- `idle`: the turn ended, not necessarily the review. Show the returned answer/state; do not mark complete.
- `finished`: report the actual answer and returned artifact links. If no final answer was produced, say so. A finished session without findings is not proof of a clean review.
- `failed` / `stopped`: show the actual state, `failure_reason` and `job_url` when returned. Do not restart unless the user asks for a new attempt after reviewing the old one.
- Unknown status: preserve it and the session link, stop mutations, and report the unsupported state.

Before sending input, the last CI job must have finished. After `input_rejected`, tell the user why, wait until the condition clears, refresh status and submit again only with their approval. After `input_unknown`, inspect the same session rather than resending. If the same prompt was already submitted, use the GitLab session page.

## Return evidence

Return the MR URL and snapshotted head, `run_id`, `workflow_id`, session URL, current state and check time. Distinguish the submitted head from the revision actually reported by DAP; if the latter is absent, do not claim it is pinned. Cite only actual returned comments/MRs and call out `artifacts_truncated`. For errors, separate transport/authentication failure from a Flow that ran and failed. Neither a successful start nor `finished` alone proves that the review passed. Do not publish a duplicate summary comment, approve the MR, or merge it as part of this skill.
