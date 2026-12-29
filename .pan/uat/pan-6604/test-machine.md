# PAN-6604 test machine (WI-3, D-3, D-4)

Set up 2026-12-28 19:22 to 19:36 UTC, from the workspace build of `aea3269edb6` (`npm run build`, exit 0).

## Machine

- Home `~/.odk-slack`, port `3431`, tmux socket `overdeck-slk`, environment id
  `1fac8acc-b2ed-4e29-8e0c-ca089ffc44e6` (the main dashboard is `e91ffda1-431a-483d-a6e4-a72079516ea4`).
- `~/.odk-slack/run <command>` runs a command as this machine. `~/.odk-slack/start-server` starts the server with
  `env -i` from the test project's directory.
- `config.yaml` (0600) is the main one without `tracker_keys` and `integrations`, with `traefik.enabled: false`.
- `OVERDECK_ANYWHERE_SUPERVISOR=1` is needed: without it a second dashboard never joins the directory.

**Deviation: `~/.overdeck.env` is hidden.** On the first start the machine read that file and listed 378 issues of
another project from Linear and 196 from GitHub. It ran about three minutes and was stopped. Several readers open the
file by its path, so blank variables do not help. `run` now uses `bwrap` to put an empty file over it, for these
processes only, and passes the GitHub sign-in as `GITHUB_TOKEN`. After that the machine listed 2 issues, both its own.

## Project

Private repository `eltmon/overdeck-slack-check`, cloned at `~/Projects/overdeck-slack-check`, key `slkcheck`, prefix
`SLK`, two README issues, the ask rule and `ask.md` of the plan.

## Checkpoints before the first mention

- `run pan issues --tracker github` lists both issues. Without `--tracker`, the command asks Linear and finds nothing.
- A Claude Code conversation in `slkcheck` was told to run `ask.md`. It stopped at a permission prompt that shows the
  command literally and names the rule `Bash(printf odk-ask*)`. The conversation was archived without an answer.
- `sequencer-slkcheck` appeared and was stopped.

## Main dashboard

`config.yaml` has no `integrations`, `projects.yaml` has no `slkcheck`. The project count went from 24 to 25 since the
preflight, because another session added `odc` at 19:14 UTC, before this machine existed. SHA-256 of the sorted keys is now
`8d4573d80c166c1bf0acfcb529f9dd25145732cfd004158069c0fabcbaf33273`.
