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
- **Start the server from the test project's directory** with a clean environment (`env -i`), and restart it after `pan account login`. Keep `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`: without them `systemd-run` fails and every agent start answers "did not start".
- **`config.yaml`** is the main one without `tracker_keys` and `integrations`, with `traefik.enabled: false`. `projects.yaml` holds only the test project.
- **Use `run pan issues --tracker github`.** Without `--tracker` the command asks Linear and finds nothing.
- **The account needs a free machine slot.** The free plan has three. A sign-in code lives 15 minutes, so start the sign-in only when somebody is there to approve it.

The test project is the private repository `eltmon/overdeck-slack-check` (key `slkcheck`, prefix `SLK`). It has issues that each add one line to the README, a rule that makes Claude Code ask before `printf odk-ask*`, and `ask.md` with such a command. The command is in a file because Slack would change its characters.

## People and channels

The app lives in the free Slack workspace `Overdeck`. The channel `slk-main` gets the test project as its default; `slk-open` gets none. The installer writes most messages. AC-5 needs a second real member who is not on the allowlist: the installer is always allowed, so their own message can never count as a stranger's.

## The checks

Run `npx wrangler tail overdeck-connect --format json` into a file outside the repository the whole time. It holds install codes and headers, so never commit it, and delete it after the last scan. Put one random marker word into every message; the last scan looks for it. Invite Overdeck to both channels first, and set the test project as the default of `slk-main`.

| Check | Do | Expect | Run of 2026-12-29 |
| --- | --- | --- | --- |
| Install | **Install Slack** on the test machine; finish in the same browser within 15 minutes | `pan integrations list` shows the workspace as `active` on this machine | passed |
| AC-1 | `@Overdeck fix SLK-1` in `slk-main`; later merge the pull request | "Overdeck works on SLK-1. The result is posted here.", the pull request line, the merged line | passed before PAN-8000, when the first line was "Sent to …": first post after 0.6 s, pull request line after 142 s, merged line 137 s after the merge |
| Question | `pan tell agent-slk-1` to run `pan ask` with two options | A direct message with two buttons; the click reaches the agent; one line in the thread, without the question | passed |
| AC-2 | A question in `slk-main`, then one in `slk-open` | The answer in the thread; in `slk-open` first "Which project is this about?" | passed |
| AC-3 | Ask a question in `slk-main` that takes a while. While it runs, `pan tell` its conversation to run the command in `ask.md` | A direct message with **Allow** and **Deny** and exactly the command; **Allow** runs it | failed: [PAN-7875](https://github.com/eltmon/overdeck/issues/7875), [PAN-7876](https://github.com/eltmon/overdeck/issues/7876) |
| AC-4 | Stop the test server, mention SLK-2, start the server | "Queued: … is offline.", then one start | passed |
| AC-5 | A second person mentions Overdeck and writes it a direct message | Only that person sees the refusal; nothing starts | pending: no second person. A signed mention of an unknown user started nothing |
| AC-6 | `health`, then `replay` with the time of the AC-1 mention; end the tail; `scan --marker <word>` over the tail, `server.log` and the evidence | 401 for bad and stale signatures; `duplicate` and no new post; the scan exits 0 | passed |
| Status line ([PAN-8249](https://github.com/eltmon/overdeck/issues/8249)) | An allowed second person asks a question, and the installer approves it | The line "Your message waits for … approval." changes in place to "… approved your message.", without a second line and without a notification | not run yet |

What is easy to get wrong:

- **A Slack message cannot order a command.** The conversation gets the text marked as data, so "run this command" is refused. That is why AC-3 sends the command from the test machine. It has to arrive while the Slack question is open: the relay does not watch a conversation whose question is answered.
- **Agents may not merge**, also not in the test repository. The operator merges the pull request of AC-1.
- **The merged line is not immediate.** It follows the dashboard's own state, which reads GitHub from time to time.
- **Slack moves the cursor while it draws a mention.** A script that types a message must compare the text box with the wanted text before it sends.
- **`replay` with an unknown `--user` and a new time** is a stranger's test without a second person. It proves that nothing starts, not what the person sees.
- **Do the two last facts at the end.** Switching off the Messages tab and removing the app both break the other checks.

## Facts

`.pan/uat/pan-6604/facts.md` has the answers and how each was seen. A mention inside a thread arrives as two events, and the Worker drops the second. A click carries `message.thread_ts`. A `<` in a command is shown literally. Without the Messages tab nobody can write a direct message. After the app is removed, Slack answers `auth.test` with `account_inactive`, and Overdeck drops the installation within seconds.

## Clean up

In this order:

1. Remove the installation: `pan integrations uninstall --provider slack --yes` on the test machine, or **Remove App** on the app's page in the workspace. Never remove another provider's entry; the list shows the whole account.
2. **Before the sign-out**, run `pan machines forget <its environment id>` on the test machine. A machine can only remove itself. After the sign-out only the account page can do it, and there the test machine can have the same name as the main one.
3. `pan account logout` on the test machine, stop the server, `tmux -L overdeck-slk kill-server`.
4. Delete the signing secret, the token file and the Worker log by their literal paths.
5. Compare the main dashboard's `integrations` and project list with the values from the start.

Keep the Slack app, the workspace, the Worker's `SLACK_*` secrets, the test repository and `~/.odk-slack`. The next run needs a new installation, and with it a person: overdeck.ai asks for a GitHub sign-in, and Slack for **Allow**.

## Findings

| Issue | What |
| --- | --- |
| [PAN-7872](https://github.com/eltmon/overdeck/issues/7872) | overdeck.ai answered 502 during the install; opening the link again helped |
| [PAN-7875](https://github.com/eltmon/overdeck/issues/7875) | Permission prompts of issue agents are not recognised |
| [PAN-7876](https://github.com/eltmon/overdeck/issues/7876) | The permission message shows leftover screen text |
| [PAN-7877](https://github.com/eltmon/overdeck/issues/7877) | "Your message did not arrive." after a start that worked |
