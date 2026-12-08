# Project instructions

- Reply in Chinese or English. Keep changes scoped to this project.
- This repository holds the DeepSeek Harness native plugin `dsh-gitlab-dap`. It is not GitLab product code. The WorkBuddy expert and Buddy configuration live in the separate `workbuddy-gitlab` repository.
- Use `npm run check` and `npm test` for validation. See README.md for environment setup and release steps.
- Keep `engines.dsh` and the DSH peer ranges limited to releases on which the full test suite has passed.
- Keep skill behavior consistent with the same-named skills in the WorkBuddy expert, while describing this plugin's own tools.
- Never include credentials, pilot records, state databases or private MR output in a distributable package or Git commit.
- Preserve instance/account matching, explicit DAP authorization and journal recovery safeguards.
- Keep released tarballs immutable. Update `package.json` version, README, CHANGELOG.md, VALIDATION.md and COMPATIBILITY.md for a release.
- Commit subjects must be English, capitalized and contain no AI attribution. Branch names must not start with a number or an AI tool name.
- Do not publish a package, push to a remote or start a real DAP review unless the user requests it.
