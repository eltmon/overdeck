# Software factory live check

How to try each part of the software factory once with the real service, and what each try found ([PAN-7673](https://github.com/eltmon/overdeck/issues/7673)). The automated tests of these parts use made-up answers; the [factory pilot](PIPELINE-GATES.md) does too. The evidence files are in `.pan/uat/pan-7673/` (first try) and `.pan/uat/pan-7779/` (second try).

## Results

A part is either tried, with a day and a result, or not tried with the real service. The user docs say the same thing in the section of each part.

| Part | Tried | Day (UTC) | Result | Evidence or issue |
| --- | --- | --- | --- | --- |
| [GitHub Issues](#github-issues) | yes | 2026-12-28 | Works from the mention to "ready to merge": one start, one status comment edited in place, the question and its answer, stop, and no second run for a delivery sent again. Defect found: a project added while the dashboard ran had its events refused until a restart ([#7792](https://github.com/eltmon/overdeck/issues/7792)); fixed in 0.102.1, not tried again with the real service | [Run](../.pan/uat/pan-7779/github-issues.md) |
| [Jira Cloud](#jira-cloud) | yes | 2026-12-28 | Works from the label to the merge, with Jira Cloud's own automation rules and the overdeck.ai inbox: one status comment edited in place, the question and its answer, "ready to merge", and stop. No defect found | [Run](../.pan/uat/pan-7779/jira-cloud.md) |
| [Jira Data Center](#jira-data-center) | yes | 2026-12-28 | Works from label to merge with Jira's own automation rules. Defects found, all fixed and tried again with a real Jira the same day; each repair holds: a project without a `workspace:` block refused the first start and committed Overdeck's own files ([#7728](https://github.com/eltmon/overdeck/issues/7728)); Jira said "working" when no agent ran ([#7729](https://github.com/eltmon/overdeck/issues/7729)); links used port 3011 ([#7730](https://github.com/eltmon/overdeck/issues/7730)) | [First try](../.pan/uat/pan-7673/jira-data-center.md), [repairs](../.pan/uat/pan-7779/jira-repairs.md) |
| [Rally](#rally) | no | | Not tried with the real service: Rally has no free test access, and no Rally outside an employer or customer is known. Starts are no longer refused since [PAN-6605](https://github.com/eltmon/overdeck/issues/6605) | [Record](../.pan/uat/pan-7673/not-tried.md) |
| [Shared queue](#shared-queue-and-notes) | no | | Not tried with the real service: the operator chose on 2026-12-28 to leave it untested. It needs a second account | [PAN-7779](https://github.com/eltmon/overdeck/issues/7779) |
| [Notes and mentions](#shared-queue-and-notes) | no | | Not tried with the real service: the operator chose on 2026-12-28 to leave it untested. It needs a second account | [PAN-7779](https://github.com/eltmon/overdeck/issues/7779) |
| Linear | yes | 2026-12-14 and 2026-12-15 | All 15 checks passed | [Runbook](LINEAR-AGENT-LIVE-CHECK.md), [PAN-6150](https://github.com/eltmon/overdeck/issues/6150), [evidence](../.pan/uat/pan-6150/README.md) |

## Rules

- Use throwaway projects only. Never use a repository, Jira or Rally of an employer or a customer.
- Change no product code during a check. A defect becomes a GitHub issue, and its row says at which step the try stopped.
- Evidence holds times, ids and Overdeck's own fixed texts. It holds no names, message bodies, trigger URLs (they contain a secret), license text or tokens. Before each evidence commit, both scans exit 0:

  ```bash
  node scripts/anywhere/linear-live-check.mjs scan .pan/uat/pan-7673
  node scripts/anywhere/jira-live-check.mjs scan .pan/uat/pan-7673
  ```

  Scan the folder of the run you write, for example `.pan/uat/pan-7779`.

- Never print `~/.overdeck/config.yaml` and never search it for a key name. Compare SHA-256 digests to prove that it did not change.
- Every run uses the same test issue: "Add one line to NOTES.md with a word. First ask the operator with the AskUserQuestion tool: which word, alpha or beta?" It names AskUserQuestion because Overdeck never posts `pan ask` decisions to GitHub or Jira.

## Test machines

Two extra dashboards run on the same computer, each with its own home. They are set up as "Prerequisites" in [the Linear live check](LINEAR-AGENT-LIVE-CHECK.md#prerequisites) describes, with these values.

| | Machine F | Machine S (second person) |
| --- | --- | --- |
| Home, link | `~/.overdeck-factory-check`, `/tmp/odk-fc` | `~/.overdeck-factory-check-b`, `/tmp/odk-fcb` |
| Port, tmux socket, wrapper | 3413, `overdeck-fc`, `fc` | 3414, `overdeck-fcb`, `fcb` |
| Project | `odf`, Jira key `ODF`, `~/Projects/overdeck-factory-check` | a second clone, `~/Projects/overdeck-factory-check-b` |
| Code | private GitLab repository `eltmon/overdeck-factory-check` | the same |
| Test keys | `~/.overdeck-factory-check/.overdeck.env` | none |

- Start F before S the first time. Both register one repository, so the home that was started first is responsible for it, and S only looks: S answers, shares and writes notes, but starts nothing ([A second dashboard with its own home](CONFIGURATION.md#a-second-dashboard-with-its-own-home)).
- Start each server from its project's directory. Leave the deacon on: `OVERDECK_DISABLE_DEACON` makes a peer dashboard, and a peer refuses Jira delegation and team requests.
- The test `config.yaml` is a copy of the main one with `tracker_keys` and `integrations` taken out, `traefik.enabled: false` and `user_access: [glab]`. A test key goes into the machine's own `<home>/.overdeck.env` (mode 0600), never into the wrapper: the dashboard drops the tracker variables of its shell at start. Never copy `environment-id.json`, `account.json` or key files.
- `projects.yaml` holds only the test project, with `quality_gates` that run `true`.
- Stop a server by the pid that listens on its port.
- GitHub Issues and Jira Cloud run on the main dashboard instead. GitHub events reach only that dashboard, and the overdeck.ai inbox needs a machine place in the directory.

## Jira Data Center

This part needs nobody else. Prepare machine F first, because the test license runs for 3 hours.

**Before a second run on the same machine F:**

- Point F's `server.js` link and the path in its `bin/pan` at the build under test, while F is stopped. Remove F's old trigger.
- Rename `delegation-ledger.json` and `jira-delegations.json` in F's `integrations/`. A new Jira repeats the old event numbers, and F would drop them as already handled.
- Read `.git/info/exclude` of the test clone. It must not hide `.claude/`: an agent of an earlier run may have added that line, and then a run cannot show [#7728](https://github.com/eltmon/overdeck/issues/7728).
- After step 3, create as many filler issues as F has old test issues. A new Jira counts from ODF-1 again, and F still holds branches and records of those keys.

1. Start Jira and a database. The image offers no built-in database, so it needs PostgreSQL:

   ```bash
   docker network create odf-net
   docker run -d --name odf-jira-db --network odf-net --memory 1g -e POSTGRES_USER=jira -e POSTGRES_PASSWORD=jira \
     -e POSTGRES_DB=jira -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --lc-collate=C --lc-ctype=C" postgres:16
   docker run -d --name odf-jira --network odf-net -p 127.0.0.1:8095:8080 --add-host=host.docker.internal:host-gateway \
     --memory 4g --cpus 4 -e JVM_MAXIMUM_MEMORY=2048m atlassian/jira-software:10.3.24
   ```

2. Open `http://127.0.0.1:8095`. Database: PostgreSQL, host `odf-jira-db`, port 5432, name, user and password `jira`, schema `public`. Creating the tables takes about two minutes. If Jira answers 503 or an error page afterwards, run `docker restart odf-jira`.
3. Paste Atlassian's [10 user Jira Software Data Center license, expires in 3 hours](https://developer.atlassian.com/platform/marketplace/timebomb-licenses-for-testing-server-apps/). Never commit it. Create project `ODF` and two users; the second stays off the list.
4. Create a personal access token. Put it into F's own `<home>/.overdeck.env` as `JIRA_API_TOKEN`, with `JIRA_BASE_URL=http://127.0.0.1:8095`. Restart F.
5. Give the test repository a CI job. Without a green pipeline Overdeck never posts "ready to merge".
6. Run `fc pan triggers add odf --jira-project odf --allow me` and build the two rules as [the user docs](../configuration/issue-trackers.mdx) say, with the host replaced by `host.docker.internal:3413`. Add `http://host.docker.internal:3413/*` to Jira's allowlist. An agent can make both rules and the allowlist entry through Jira's REST interfaces (`/rest/cb-automation/latest/project/<id>/rule`, `/rest/whitelist/latest/`).
7. Run: the second user adds the label (nothing starts); the first user adds it (a run starts); `/overdeck stop` on another issue; answer the question with `/overdeck 2`; merge with `glab mr merge` after the "ready to merge" comment; the status comment says "merged". Overdeck posts one result comment per run, so a "done" comment arrives only when no "ready to merge" comment came first. Automatic planning may choose the default without a question. If it does, comment `/overdeck` with the request to ask first.

**Cleanup.** Stop F by the pid that listens on 3413. Remove both containers and the network `odf-net`. Keep F's home, `~/Projects/overdeck-factory-check` and the GitLab repository for the next run.

**Status (2026-12-28): tried, works.** The table above links the three defects the first try showed. A second try with a real Jira confirmed each repair. Evidence: [first try](../.pan/uat/pan-7673/jira-data-center.md), [repairs](../.pan/uat/pan-7779/jira-repairs.md).

## GitHub Issues

Runs on the main dashboard, because the App's events arrive only there. The private repository `eltmon/overdeck-github-check` exists already.

1. The operator gives the App `overdeck-agent` "Issues: read and write" and the "Issue comment" event, accepts both on the installation and adds the test repository there. The permission applies to every repository the App covers. `pan github status` then lists neither as missing.
2. Save the SHA-256 digests of `~/.overdeck/config.yaml` and `~/.overdeck/projects.yaml`. Register the test project with prefix `OGC` and quality gates that run `true`. Turn delegation on for this repository only, as [the user docs](../configuration/issue-trackers.mdx) say. The delegation row of `pan doctor` is ok.
3. Give the repository a CI job. Without green checks Overdeck never posts "ready to merge". A commit status can stand in: after each push to the pull request, set `state=success` and `context=live-check` on the head commit.
4. Open the test issue and comment `@overdeck-agent please do this`. Expect one start, one status comment that is edited in place, and the question as a comment. Answer with `@overdeck-agent 2` and expect one "is ready" comment. On a second issue: start, then `@overdeck-agent stop`.
5. Press **Redeliver** on one delivery in the App's webhook history, or ask GitHub for it with `POST /app/hook/deliveries/<id>/attempts` as the App. No second run starts.

**Cleanup.** Remove the project and the delegation entry, keep other edits made meanwhile, and compare the digests. Keep the repository.

**Status (2026-12-28): tried, works.** The one defect, [#7792](https://github.com/eltmon/overdeck/issues/7792), is fixed in 0.102.1 and was not tried again with the real service. The App keeps the permission to write issues. Evidence: [the run](../.pan/uat/pan-7779/github-issues.md).

## Jira Cloud

Runs on the main dashboard with an inbox trigger, because Jira Cloud's events come in through the overdeck.ai inbox.

1. Somebody signs in to Atlassian with a private account. Create a free site `overdeck-factory-check` with project `ODC` and an API token. Atlassian emails a code before it shows the token page, so that person must be there to create the token and to revoke it.
2. Register project `odc`. Put the token, the email and the site in Settings → Tracker Keys. Move the token through a protected field, never through the chat.
3. Run `pan triggers add odc --jira-project odc --allow me --inbox` and build the two printed rules in Jira, under **Space settings → Automation**, where Jira calls them flows. An agent can also make them through Jira's [automation REST interface](https://developer.atlassian.com/cloud/automation/rest/api-group-rule-management/). If the inbox is refused, send the printed body with `curl` after the real label or comment, and record "automation rule not tried".
4. Run step 7 of [Jira Data Center](#jira-data-center) without the second user. The test repository needs a CI job here too. Jira Cloud has no allowlist to fill.

**Cleanup.** Remove the trigger in **Settings → Anywhere → Triggers**, which also deletes its inbox. Do not use `pan triggers remove` here: it leaves the inbox behind. Stop the `ODC` agents, delete the two rules, remove the keys and the project, and revoke the API token. Keep the site.

**Status (2026-12-28): tried, works.** No defect found. Evidence: [the run](../.pan/uat/pan-7779/jira-cloud.md).

## Rally

Needs a Rally that belongs to no employer or customer. Rally has no free access, and its sandbox has no API keys.

1. Get the API key through a protected field and put it into F's own `<home>/.overdeck.env` as `RALLY_API_KEY`, with `RALLY_WORKSPACE`. Restart F.
2. Do the four read checks in "Implementation checkpoint" of the draft plan `.pan/drafts/pan-6509.md`.
3. In a throwaway project, write `@overdeck start` in the discussion of the test work item and follow one run to its end.

**Status (2026-12-28): not tried with the real service.** Starts are no longer refused since [PAN-6605](https://github.com/eltmon/overdeck/issues/6605).

## Shared queue and notes

Runs on machines F and S: two accounts, two dashboards on one computer. Never write "two computers" in the result.

1. Add the second account to overdeck.ai for 7 days on the admin page. Sign F in as the operator and S as the second account with `pan account login`, each in its own browser profile. Restart each server afterwards. A `machine_limit` line in the log is harmless. Never sign out the machines of PAN-6619 on ports 3411 and 3412.
2. On F, share project `odf` and invite the second account as **Editor**. On S, accept the invitation on the second clone.
3. Give dashboard access and open the link in the second profile at `http://<this computer's network address>:3413`. Never use `127.0.0.1` for the second person: the dashboard trusts local requests as the operator, so the test would prove nothing. `fc pan team audit odf` must name the second account.
4. **Queue:** an agent asks two questions, one after the other. The second account answers the first and becomes owner. The operator's answer to the second is refused with "Owned by". Press **Take**, then answer. The access log shows all of it.
5. **Notes:** the second account mentions the operator on the task, and the operator's inbox shows one unread note. Follow, pin and snooze work. Both tick "Show me to my team" and see each other. After a change to **Viewer** the second account can neither answer nor write.

**Cleanup.** Remove the member, end the grant, and stop F and S by the pids that listen on 3413 and 3414.

**Status (2026-12-28): not tried with the real service.** The operator chose on 2026-12-28 to leave it untested.
