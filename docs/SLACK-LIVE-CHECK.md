# Slack live check (AC-1 to AC-6)

How to check Overdeck's Slack app against the real Slack and the deployed connect Worker, and what the first run found ([PAN-6604](https://github.com/eltmon/overdeck/issues/6604), 2026-12-28). The evidence is in `.pan/uat/pan-6604/`. [PAN-7675](https://github.com/eltmon/overdeck/issues/7675) repeats the run.

Evidence holds no token, secret, code, message text or person's name. Before every evidence commit, `node scripts/anywhere/slack-live-check.mjs scan .pan/uat/pan-6604` must exit 0.

## The check tool

`scripts/anywhere/slack-live-check.mjs` (logic in `slack-live-check-lib.mjs`, tests in `tests/unit/scripts/slack-live-check.test.ts`) reads secrets only from files. It prints `ok   <step>` or `FAILED <step>: <detail>` per line and exits 0 or 1.

| Command | What it checks |
| --- | --- |
| `health [--connect <url>] [--signing-secret-file <path>]` | `/healthz` has `slack: true`; an install without a state is refused; a bad signature is refused on both webhooks. With the secret also: a correctly signed but 301 s old event is refused, and a signed `url_verification` gets its challenge back. |
| `replay --signing-secret-file <path> --team <id> --channel <id> --ts <ts> --user <id> --bot-user <id>` | Sends a signed mention to the live Worker, marked as a retry of Slack. With the time of a real mention it must be a `duplicate`. |
| `auth-test --token-file <path>` | What Slack says about a bot token: `ok`, or the name of the error. |
| `scan [--marker <word>]… <path>…` | Fails on token shapes, secrets and the marker words. It prints line numbers, never the match. |

## The test machine

A second dashboard on the same host, built from the branch under test: home `~/.odk-slack`, port 3431, tmux socket `overdeck-slk`. `.pan/uat/pan-6604/test-machine.md` has the details. What is easy to get wrong:

- **Hide `~/.overdeck.env`.** Several readers open that file by its path, whatever `OVERDECK_HOME` says, so the test machine would list the host's real Linear and GitHub issues. The wrapper `~/.odk-slack/run` starts everything in `bwrap` with an empty file over it, and passes the GitHub sign-in as `GITHUB_TOKEN`.
- **Set `OVERDECK_ANYWHERE_SUPERVISOR=1`.** Without it a second dashboard never joins the overdeck.ai directory.
- **Start the server from the test project's directory** with a clean environment (`env -i`), and restart it after `pan account login`.
- **`config.yaml`** is the main one without `tracker_keys` and `integrations`, with `traefik.enabled: false`. `projects.yaml` holds only the test project.
- **Use `run pan issues --tracker github`.** Without `--tracker` the command asks Linear and finds nothing.
- **The account needs a free machine slot.** The free plan has three. A sign-in code lives 15 minutes, so start the sign-in only when somebody is there to approve it.

The test project is the private repository `eltmon/overdeck-slack-check` (key `slkcheck`, prefix `SLK`). It has issues that each add one line to the README, a rule that makes Claude Code ask before `printf odk-ask*`, and `ask.md` with such a command. The command is in a file because Slack would change its characters.

## People and channels

The app lives in the free Slack workspace `Overdeck`. The channel `slk-main` gets the test project as its default; `slk-open` gets none. The installer writes most messages. AC-5 needs a second real member who is not on the allowlist: the installer is always allowed, so their own message can never count as a stranger's.
