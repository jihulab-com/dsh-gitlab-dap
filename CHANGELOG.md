# Changelog

## 0.1.4

- Point `repository` in `package.json` at the GitHub repository. The DSH community plugin index only accepts an npm package whose `repository` matches the listed GitHub repository, so 0.1.3 did not appear in Plugins → Discover. Plugin behavior is unchanged.
- Publish to GitHub as one `jihulab-com` snapshot commit per release with `scripts/publish-github.sh`; JiHuLab keeps the full history.
- Document installing from npm with `dsh plugin add dsh-gitlab-dap` and publishing the release tgz to npm.
- Remove WorkBuddy details from the README, `VALIDATION.md` and `COMPATIBILITY.md`, and move the receipt migration steps to the recovery reference.

## 0.1.3

- Fix remote history matching: GitLab records a `code_review/v1` goal as the MR iid and links the MR in `source_merge_requests`, so history never matched an MR. Active sessions from other clients now block a duplicate start, and `gitlab_dap_bind` and `gitlab_dap_adopt` can find their candidates. An exact MR URL goal is still accepted; an iid alone never matches.
- `gitlab_dap_check` no longer fails when the connection does not expose `get_server_version` (JiHuLab does not). It returns `server: null` and `server_version: "not_exposed_by_mcp"`.
- Test history fixtures now use the session shape GitLab actually returns.
- Document installing from GitHub Releases and from a pinned GitHub tag or commit, and the GitHub mirror release steps.
- Align the README and both Skills with the WorkBuddy `gitlab-collaboration` 0.3.2 expert: same section structure, usage examples, scope, cost and data notes, status handling and delivery rules, adapted to this plugin's tools.
- Rewrite the MCP contract and recovery references as tool tables and recovery decisions.
- Rename `validation.md` and `compatibility.md` to `VALIDATION.md` and `COMPATIBILITY.md` and write them in Chinese.
- Add `AGENTS.md` and `CLAUDE.md` project instructions.
- License the project under Apache-2.0: add `LICENSE` and `NOTICE`, and set `license`, `author` and `repository` in `package.json`.
- Remove the link to the private design document from the README.

## 0.1.2

- Support DSH `0.2.2-rc.3` through `0.2.2-rc.5`: `engines.dsh` and the DSH peer ranges are now `>=0.2.2-rc.3 <=0.2.2-rc.5`. DSH 0.2.2-rc.5 refused 0.1.1 because it pinned rc.3 exactly. No plugin API changed between these releases; the full test suite passes on each.
- Develop and test against rc.5 by default.

## 0.1.1

- Allow resubmitting an input that GitLab explicitly rejected (for example, while the previous CI job is still running) when a fresh read shows the same pending request. Each attempt still needs DSH approval; timeouts and lost connections still never resend.
- Lower the default `maxSummaryBytes` from 2 MB to 256 KB so summaries fit the model context and send less code to the model endpoint.
- Refuse Windows at startup with a clear `UNSUPPORTED_PLATFORM` error and declare `os: [darwin, linux]`.

## 0.1.0

- Add a DSH native plugin bundle for GitLab MR summaries and DAP code reviews.
- Add private SQLite reservations, identity scopes, recovery, and input deduplication.
- Guard raw MCP writes and use DSH authorization and job lifecycle services.
- Package two Skills, OAuth connection templates, and installation and recovery guidance.
- Add local tests against the actual DSH runtime with simulated remote responses.
