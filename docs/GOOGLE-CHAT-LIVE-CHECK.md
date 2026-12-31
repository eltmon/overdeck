# Google Chat live check

How to register Overdeck's Google Chat app, prove the facts that Google does not document, and try the whole way with the real service ([PAN-7721](https://github.com/eltmon/overdeck/issues/7721)). How the app works is in [CONNECT-SERVICE.md](CONNECT-SERVICE.md). The evidence files are in `.pan/uat/pan-7721/`.

**Status (2026-12-29): the facts and the live check are done with a personal Google account** (sections 2a, 4 and 5). The app for everybody is not registered; that is [PAN-7676](https://github.com/eltmon/overdeck/issues/7676).

## Terms

- **Probe app:** a second, throwaway Google Cloud project with its own Chat app. Its endpoint is the recorder.
- **Recorder:** `google-chat-live-check.ts record`. It receives the probe app's events through a tunnel and stores them masked.
- **Dark deploy:** the Workers run the new code without Google secrets, so `/healthz` says `googleChat: false`.
- **Person A** administers the Google Workspace and connects. **Person B** is a second user in it. **Person C** is a private Google account outside it.
- **Machine G:** an extra dashboard on the same computer with its own home.

## Rules

- No token, key, code, name, address or message text goes into a commit, a log, a comment or a tool's output. Write `<person-a>`, `<person-b>` and `<person-c>`.
- Evidence holds times, counts, statuses and Overdeck's own fixed texts. Before each evidence commit, both scans exit 0:

  ```bash
  node scripts/anywhere/linear-live-check.mjs scan .pan/uat/pan-7721
  node scripts/anywhere/jira-live-check.mjs scan .pan/uat/pan-7721
  ```

- Downloaded secrets stay in `~/.overdeck/tmp/pan-7721/` (folder 0700, files 0600) and are deleted by their exact paths. Take no picture of a page while it shows a secret.
- Change no Worker or product code during the check. A fact that turns out different becomes an issue, and the step is done again after its fix is live.
- People open every page in their own Chrome. Send the page's public address to the conversation `conv-flywheel`, which opens it there. Never send a localhost link, and do not use `request_sign_in`.
- Each deploy needs the operator's yes at that time, with the exact commit.
- Never change an MX record of `overdeck.ai`, and skip Google's "Activate Gmail". Otherwise mail to `support@overdeck.ai` stops.

## The check tool

`scripts/anywhere/google-chat-live-check.ts` (logic in `google-chat-live-check-lib.ts`, tests in `tests/unit/scripts/google-chat-live-check.test.ts`) runs the connect Worker's own functions, so a pass here is a pass of that code. Run it with `npx tsx`. Each line is `ok   <step> (<detail>)` or `FAILED <step>: <detail>`; the exit code is 0 or 1. It reads secrets only from files.

| Command | What it does |
| --- | --- |
| `health --expect dark\|live [--connect <url>] [--account <url>]` | Four requests without a secret, no retry. `/healthz` has `googleChat` false or true. `/i/google-chat/install` answers 503 or 400. An event without a token answers 503 or 401. The account Worker's owner check names `state`; an old account Worker names `redirect_uri`. |
| `record --port <n> --public-url <url> --project-number <n> --key-file <path> --client-file <path> --out <dir>` | Listens on 127.0.0.1 for the probe app's events, checks Google's token, and writes each masked body to `<dir>/<nn>-<kind>.json`. `<dir>` must be new or empty. It prints the probe's sign-in page at the start. Ends with Ctrl+C. |
| `probe-off --key-file <path> --space <id>` | One post while the probe project's Chat API is off (C3). Any well-formed space id will do, for example `AAAA`. |
| `upload --key-file <path> --space <id> [--size <bytes>]` | Uploads and posts a made-up patch twice, once for each way that Google has: resumable, which the Worker uses, and multipart. 300 KiB without `--size`, so the resumable way needs two pieces. Test space only (PAN-8250). |

**Words.** The first word of a message to the probe app chooses the answer. On a card, it is the first word typed into the field.

| Word | What happens |
| --- | --- |
| `retry` | The first delivery fails with 500. The next one is compared with it and answered. |
| `private` | The answer goes to the writer only (`privateMessageViewer`). |
| `probe` | About 14 posts and changes in that place: five sizes, a reply, a repeated request, a repeated message id, and cards. Wait for the line `probe-done`. |
| any other word | "Recorded." |

**What is stored.** Masking is an allowlist. These stay as they are: keys, numbers, booleans, times in fields that end with `Time`, the enum values of `type`, `spaceType`, `hostApp`, `platform`, `spaceThreadingState` and `messageHistoryState` and `source`, and the words `users`, `spaces`, `threads` and `messages` in a resource name. `authorizationEventObject` becomes `{}` and a link `https://example.com/x`. Every other string becomes a random stand-in of the same length, so ids still match each other within one run. A body whose token Google did not sign is never read. A body with a Google token whose claims differ is stored, but starts no post.

### Files of an answer (PAN-8250)

Whether Google takes a file from Overdeck is **not confirmed with a live call**. The documentation says that an app may upload with the scope `chat.bot`, into a space of its own organization without people from outside, and it shows only the multipart way. The test app was made with a personal account and has no organization.

The key file is only a secret of the Worker, so `upload` cannot run on 2026-12-31. The trial goes through the live Worker instead, with one made-up patch and before any release.

**The trial.** `npx tsx scripts/anywhere/google-chat-file-trial.ts --space <the space's name or id>` sends the patch with the code of the dashboard. It speaks as this computer, and overdeck.ai keeps one connection for each computer. So the running dashboard loses its connection (close code 4011) and does not take it back by itself. Nothing is lost: messages, webhooks and approvals wait at overdeck.ai, for up to 24 hours. The script reads four files of the Overdeck home and writes nothing.

1. The operator's yes to the deploy at an exact commit, and to everything else that this commit makes live. `npx wrangler deployments list` in `services/connect` names the version that runs; note it for the way back.
2. Add `files:write` to the Slack app, then `npx wrangler deploy` from a throwaway worktree at the commit.
3. Run `npx wrangler tail overdeck-connect --format json --search google-chat-file-` into a file outside the repository. It can hold request headers, so delete it afterwards.
4. Run the script once, from a checkout of the same commit with `OVERDECK_HOME` unset. Each run that gets through posts one more message.
5. `pan restart`, also when a step failed. Then the dashboard says that it is connected to overdeck.ai.
6. Look at the space: one file `overdeck-trial.patch` that opens. `npx wrangler rollback <version>` until the privacy words are published.

The script names the step that failed, and the Worker's log line says how: Google's status, its fixed word for the error or `no-json`, and `our-project` when our own Google project is at fault.

| The script says | The log says | What follows |
| --- | --- | --- |
| `ok post` | nothing | The resumable way works. Nothing to change |
| `FAILED upload: files_refused` | `google-chat-file-open`, `403 PERMISSION_DENIED` | Google does not let the app put files there. The multipart way needs the same permission, so expect the same answer. The feature stays honest: the card says it, and the answer goes without the files. The changelog promises no files in Google Chat |
| `FAILED upload: files_refused` or `upstream_unavailable` | `google-chat-file-open`, any status with `our-project` | The scope or a service is missing in our own project. Repair that and try again |
| `FAILED upload: files_refused`, `refused` or `upstream_unavailable` | `google-chat-file-open`, `400`, `404`, `405` or `501` | Google does not know this request. That points to "only multipart works", and only a trial of the multipart way proves it. The Worker then needs another plan: a file of up to 256 KiB is in one frame already, a larger one is not |
| `FAILED upload: upstream_unavailable` | `google-chat-file-open`, `200` | Google opened the upload and named no address that the Worker takes |
| `FAILED upload: …` | `google-chat-file-piece` | The upload opened, and Google did not take the bytes |
| `FAILED post: files_refused` | `google-chat-file-post` | The upload works, and Google does not take the message with the file |
| `FAILED upload: upload_unanswered` | nothing | The Worker that runs is older than PAN-8250 |
| `FAILED …: upstream_unavailable` | nothing | The Worker got no access from Google, or has no `INTEGRATION_TOKEN_KEYS` |

With a key file, `upload` tries both ways: once in a space with only the maker, and once in a space with a person of another account. Write the statuses here, and no space id or name.

## 1. Dark deploy

1. Merge everything the app needs, then do the preflight of [CONNECT-SERVICE.md](CONNECT-SERVICE.md), "Deploy".
2. Publish the privacy text with the Google Chat section first. `node scripts/render-legal.mjs --check https://overdeck.ai/privacy` prints `ok`.
3. Deploy `overdeck-account`, then `overdeck-connect`, from a throwaway worktree at the approved commit of `main`.
4. `npx tsx scripts/anywhere/google-chat-live-check.ts health --expect dark` exits 0. If it does not, run `npx wrangler rollback`, connect first.

## 2. The operator's visit

Do this only after the dark deploy, because the trial lasts 14 days. Prove machine G and the tunnel first (below). Then ask once, with this list. Everything that binds the operator or lowers a protection is theirs; the agent does every other click.

| # | The operator does | Page |
| --- | --- | --- |
| 1 | Sign in to Cloudflare (DNS record, stored rows) and GitHub, if the browser is signed out | <https://dash.cloudflare.com>, <https://github.com/login> |
| 2 | Start the 14-day trial: Business Standard, **monthly** and not annual (the page offers annual first), domain `overdeck.ai`, payment. Skip "Activate Gmail" | <https://workspace.google.com/business/signup/welcome> |
| 3 | Wait for the agent's TXT record, then press "Verify" | <https://admin.google.com> |
| 4 | Add a second user, `chat-check@overdeck.ai` | <https://admin.google.com/ac/users> |
| 5 | Sign in as person A, as person B and as person C (a private account), each in its own Chrome profile | <https://accounts.google.com> |
| 6 | Accept Google Cloud's terms as person A | <https://console.cloud.google.com> |
| 7 | Give person A the role "Organization Policy Administrator", then turn off `iam.disableServiceAccountKeyCreation` and `iam.managed.disableServiceAccountKeyCreation` | <https://console.cloud.google.com/iam-admin/orgpolicies> |

The question also says:

- the last day of the trial and the price. On 2026-12-28 [Google's page](https://workspace.google.com/pricing) said $16.80 per user and month without a commitment, $8.40 in the first three months, before tax. The check needs two users; person B is removed afterwards. [The paid subscription starts by itself](https://knowledge.workspace.google.com/admin/getting-started/about-your-google-workspace-free-trial) when the trial ends;
- how to avoid the payment: [cancel](https://knowledge.workspace.google.com/admin/billing/cancel-google-workspace) before that day under Billing → Subscriptions. Google then deletes the account and the app ends, so the four secrets are deleted first;
- that "yes" also means: the production secrets are set, and `googleChat` becomes true;
- whether a Google account with an `@overdeck.ai` address exists already (YouTube, Play, Firebase). A Workspace on that domain would conflict with it.

**Machine G.** Set it up as [FACTORY-LIVE-CHECK.md](FACTORY-LIVE-CHECK.md#test-machines) describes, with home `~/.overdeck-google-chat-check`, link `/tmp/odk-gc`, port 3415, tmux socket `overdeck-gc` and wrapper `gc`. Leave the deacon on: Google Chat runs only on a primary dashboard. The project is `eltmon/overdeck-github-check` with gates that run `true`. Give it the prefix `GCC` and its own clone: the check of PAN-7779 left an open pull request under `OGC`, and G must not take it over. The agents' GitHub token cannot add a workflow file, so a commit status named `live-check` stands in for a CI job. After you copy the main `config.yaml`, also remove its `mcp` section, because it holds the relay hostname of the main dashboard, and turn off `harnesses.auto_update` and speech. **Hide `~/.overdeck.env` from G**: the wrapper `gc` starts everything through `bwrap --dev-bind / / --ro-bind <empty file> ~/.overdeck.env`, without `GITHUB_REPOS` and `LINEAR_API_KEY`, and with `GITHUB_TOKEN` from `gh auth token`. Otherwise G lists your real issues, and its deacon tries to close them out. Check that G lists only its own issues. Sign G in with `gc pan account login`, then restart its server, or it does not join the directory ([#6573](https://github.com/eltmon/overdeck/issues/6573)). One issue must go from `gc pan start` to a pull request before the visit. Never touch ports 3411 to 3414.

**Public address.** `gc npx tsx scripts/anywhere/relay-forward.ts 3416` forwards G's own address at overdeck.ai's relay to the recorder. It needs G's sign-in and no DNS record, and it prints `ready https://<label>.mcp.overdeck.ai` when the certificate is there, after about 15 seconds. The address stays the same after a restart. A `POST` to `<address>/i/google-chat/events` without a token answers 401, and the recorder prints one line. Keep Public MCP off on G, because one hostname holds one tunnel. The free `trycloudflare.com` tunnels did not work: on 2026-12-28 no name of theirs could be reached for 45 minutes.

## 2a. The pages with a personal Google account

Decision D-15 of the plan. Google's [help](https://support.google.com/chat/answer/7655820) says that a personal account can make an app for the spaces it is in. The developer pages ask for a Workspace account. On 2026-12-29 the settings page opened for a personal account and said: "Users with personal Google accounts can only create apps for personal use. Settings such as Visibility are disabled automatically." The account's address is never written down.

**Measured on 2026-12-29:** a personal account can make the app and use it in a space.

- The app went live right after saving; no waiting time was needed.
- The maker added it to a new space with one member. The first mention reached the HTTP address one second later, signed by Google, and the app's direct answer stood below it.
- The badge "Unverified app" stands beside the app's name. No address stands beside it; the help says that it shows on hover or click.
- Adding the app to a space also opens its direct message with the maker, so two "added" events arrive.
- **Every member of the space can use the app.** A second personal account that was on no list (0 test users, visibility locked to the maker) mentioned it and clicked a card. Google sent that person's own id each time, so Overdeck can allow or refuse each person.
- A second member sees no private answer and no private card, and cannot find the app by searching. They use it only in a space where the maker added it. If the maker leaves the space, the app leaves too, says the help.

| # | Page | What to enter |
| --- | --- | --- |
| 1 | <https://console.cloud.google.com/projectcreate> | Name `Overdeck Chat test`, location "No organization", no billing account |
| 2 | `https://console.cloud.google.com/iam-admin/serviceaccounts/create?project=<id>` | Name `overdeck-chat`, no role, no users. Then Keys → Add key → JSON |
| 3 | none | The agent moves the key and runs `probe-off` while the Chat API is off |
| 4 | `https://console.cloud.google.com/flows/enableapi?apiid=chat.googleapis.com,people.googleapis.com,gsuiteaddons.googleapis.com&project=<id>` | Turn on the three services |
| 5 | `https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=<id>` | Look first. If it says that it is only for Google Workspace, stop. Otherwise the values of page 8 in section 2b, except the visibility, which is locked to the maker's own address. Markup syntax stays on Markdown, because the code writes Markdown. The consent that shows the maker's address is the operator's own click |
| 6 | `https://console.cloud.google.com/auth/overview?project=<id>` | Audience **External**, status stays "Testing", no scopes. No test users: [Google exempts](https://support.google.com/cloud/answer/15549945) apps that ask only for name and profile |
| 7 | `https://console.cloud.google.com/auth/clients/create?project=<id>` | As page 7 in section 2b |
| 8 | <https://chat.google.com> | A new space `Overdeck test`, then add the app. The operator's real space comes only after it works and they say so |

Do not click: "Start free", "Activate" or anything with a payment card; audience "Personal", because then only the maker can sign in and it can never be changed; "Publish app", "Submit for verification" or the Marketplace SDK; "Log errors to Logging"; any other project of the account.

## 2b. The pages in a partner's Workspace

Not used on 2026-12-29: the partner could not open Google Cloud without two-step verification.

Decision D-14 of the plan: the test runs in a partner's Workspace, so the trial of section 2 is not started. One project, "Overdeck Chat test", serves the probe and later the live check. Never write the partner's name or domain anywhere.

**Do not open page 1 before** the partner has said yes to the text, and the edition is known (Admin console → Billing → Subscriptions). Google asks for Business or Enterprise; with another edition, stop and ask.

**The partner makes the project.** That is the normal way: the operator's account needs no right on the organization. On 2026-12-29 Google refused the form to the operator's account ("You do not have the required resourcemanager.projects.create permission") and offered only "No organization". The partner does two things:

1. Page 1 below, with their organization as the location. A project under "No organization" does not work, because the sign-in "Internal" and the named people need the organization.
2. <https://console.cloud.google.com/iam-admin/iam>, with the project chosen at the top and not the organization: Grant access → the operator's account there → role **Owner**.

Owner on this one project covers every page below. Google says so for the [Chat configuration](https://developers.google.com/workspace/chat/configure-chat-api); for the sign-in it is expected, not documented. A smaller set of single roles is possible, but nobody has proven one. No role on the project helps when the organization [forbids service account keys](https://docs.cloud.google.com/iam/docs/keys-create-delete), the default since May 3, 2024. Then only an Organization Policy Administrator can exempt the project. That is the partner's decision and work; never ask for that role. The partner stays Owner, sees everything and can delete the project at any time.

The operator signs in and accepts terms. Every page opens in their Chrome. `<id>` is the project's ID. The key comes early, because it is the most likely refusal, and then only an empty project has to be removed.

| # | Page | What to enter |
| --- | --- | --- |
| 1 | <https://console.cloud.google.com/projectcreate> | **The partner:** name `Overdeck Chat test`; location: their organization; no billing account. Then the role Owner, see above. The operator notes the project's number and ID and checks `https://console.cloud.google.com/billing/linkedaccount?project=<id>`: no billing account |
| 2 | `https://console.cloud.google.com/iam-admin/serviceaccounts/create?project=<id>` | Name `overdeck-chat`. No role, no users |
| 3 | `https://console.cloud.google.com/iam-admin/serviceaccounts?project=<id>` | The account → Keys → Add key → Create new key → JSON. If Google refuses, stop: only the partner can allow it |
| 4 | none | The agent moves the key out of the downloads and runs `probe-off`. Wait for its word, because the Chat API must still be off |
| 5 | `https://console.cloud.google.com/flows/enableapi?apiid=chat.googleapis.com,people.googleapis.com,gsuiteaddons.googleapis.com&project=<id>` | Turn on the three services: Google Chat, People, Google Workspace add-ons |
| 6 | `https://console.cloud.google.com/auth/overview?project=<id>` | App name `Overdeck Chat test`; support and contact address: the operator's account there; audience **Internal**. Add no scopes |
| 7 | `https://console.cloud.google.com/auth/clients/create?project=<id>` | Web application, name `Overdeck Chat test`, two redirects: `<tunnel>/callback` and `https://connect.overdeck.ai/i/google-chat/callback`. Download the JSON. The window shows the secret: take no picture and do not read it aloud or copy it |
| 8 | `https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=<id>` | Configuration, see below. Only after the agent says that the recorder runs |
| 9 | <https://chat.google.com> | New space `Overdeck test` with the partner only; add the app `Overdeck Chat test` |

Page 8: "Build this Chat app as a Google Workspace add-on" on; name `Overdeck Chat test`; avatar `https://overdeck.ai/icon-512.png`; description `Start coding work from Google Chat`; interactive features on; "Join spaces and group conversations" on; HTTP endpoint `<tunnel>/i/google-chat/events`, one address for all triggers; visible to exactly two addresses, the operator's and the partner's; "Log errors to Logging" off, because error logs can hold message data.

- If any page asks for a payment card or a billing account, stop.
- If a page looks different from this list, change nothing and ask the agent.
- Files stay in the operator's downloads folder until the agent moves them. Nobody opens them, and they are not sent in a message.
- With "Internal", F7 (people outside the Workspace) stays open here. It is settled in Overdeck's own project for the Marketplace ([PAN-7676](https://github.com/eltmon/overdeck/issues/7676)).

## 3. The probe

1. As person A, create the project `overdeck-chat-probe` and a service account without roles, and download its JSON key. While the Chat API is off, run `probe-off`.
2. Turn on the Google Chat API, the People API and the Google Workspace add-ons API.
3. Start `relay-forward.ts` as described above. `<tunnel>` below is its address.
4. Sign-in: "External" and "In production", with links to `overdeck.ai`, `/privacy` and `/terms`. Create a web client with the one redirect `<tunnel>/callback` and download its JSON.
5. Start the recorder with the tunnel's address and port 3416.
6. Chat API → Configuration: "Build this Chat app as a Google Workspace add-on" stays on. Name `Overdeck probe`, the address `<tunnel>/i/google-chat/events` as the one HTTP endpoint for all triggers, "Join spaces and group conversations" on, visible to persons A and B, "Log errors to Logging" on.
7. In a space, as person A: add the app, mention it, mention it in a thread, quote a message, then `retry`, `private` and `probe`. Person B looks at the space after `private` and after `probe`.
8. Click the normal card and the private card, each with typed text. Take the picture of the cards (C1).
9. In a direct message: a message, a reply to it, `retry`, `probe`, and a click on the card.
10. Open the recorder's sign-in page (an `accounts.google.com` address) as person A, after a message of person A (F2), and as person C (F7). For person C, `sign-in` must be ok, and `person-id` fails because person C never wrote in Chat.
11. Remove the app from the space. The recorder then posts once and checks Google's refusal (C3).

Write the results into `.pan/uat/pan-7721/facts.md` and the status column below.

## The open facts

| Fact | What the code relies on | How it is settled | Status |
| --- | --- | --- | --- |
| F1 | `iss`, `aud`, `email` and key set of Google's token | line `token` | as expected, 2026-12-29 |
| F2 | The People API id is the Chat id | line `person-id` | as expected |
| F3 | Space and thread ids fit the 64 characters of a thread key | `key … of 64, longest …` in the `event` lines | as expected: 11 characters each, longest key 26 |
| F4 | `thread` and `threadReply` in a direct message | `event` lines of a direct message and of a reply | as expected: a reply has `threadReply true`, any other message has none |
| F5 | The direct answer may name one reader | word `private`; person B looks | as expected; a second member does not see it |
| F6 | A repeated event keeps its `eventTime` | word `retry`, line `retry-second` | **different, without harm:** no repeat came, in one case for 54 minutes; the writer sees "not responding" |
| F7 | People outside the Workspace can sign in without Google's review | person C, line `sign-in` | as expected with a personal account's project, audience "External", status "Testing", 0 test users |
| F8 | The real size limit of a message | lines `size-4000` to `size-31000` | 31,000 bytes arrive in full |
| F9 | Two spaces before a newline are a line break in a message sent as Markdown | the steps under "Line breaks (F9)" below | **not confirmed in the real Google Chat** |
| C1 | A card shows `&lt;` as `<`, a line break and U+00A0 | picture of the card | as expected |
| C2 | A repeated `messageId` answers 409 `ALREADY_EXISTS` | line `message-id-again` | **different, without harm:** the same request again returns the same message; another request id gives HTTP 400 `INVALID_ARGUMENT`, which the Worker never causes |
| C3 | The 403 of a disabled API has the domain `googleapis.com`; the one of a left space has not | lines `post-while-api-off` and `post-after-removal` | as expected |
| C4 | `messageReplyOption` works in a direct message | line `reply-in-thread` in a direct message | as expected |
| C5 | The app may change its private message, and `cardsV2: []` removes a card | lines `change-card` and `change-card-to-text` in a space | as expected |
| C6 | A click on a private card names the same space | `same space as the card` in the `event` line of the click | as expected |
| C7 | The text of a quoted message arrives | `quoted text` in the `event` line of the quote | as expected |

**Line breaks (F9)** ([PAN-8221](https://github.com/eltmon/overdeck/issues/8221)): the running dashboard does this; no code and no deploy are needed. Use a space with nobody else in it.

1. Connect a new conversation to the space: `pan integrations connect-conversation <space> <conversation>`.
2. Let it answer with the exact content of a file: the same two lines four times, each labelled, with a plain newline, two spaces and a newline, a backslash and a newline, and an empty line between the two lines.
3. `pan integrations send-answer <space> --json` lists the texts. Send the answer only when the listed text equals the file, trailing spaces included.
4. Note which labels show two lines, then disconnect the conversation. The one to use is the first that works of: two spaces, a backslash, an empty line. A build with PAN-8221 adds two spaces to the plain newline when it posts, so label 1 then looks like label 2.

If two spaces do not work, give `keepLineBreaks` an option for the other encoding and pass it in `google-chat-api.ts`.

**Pictures and files** ([PAN-7880](https://github.com/eltmon/overdeck/issues/7880)): send a mention with a picture, one with a PDF and one with a file from Google Drive. For each file the recorder prints its source, its kind, its size and whether the app may download it. It asks for the first KiB only and keeps nothing of it. Measured on 2026-12-29: the app may download an uploaded picture and a PDF with its own access. Also send a picture without a mention: nothing may arrive. Since [PAN-7891](https://github.com/eltmon/overdeck/issues/7891) the files go to the machine; its live checks are in [CONNECT-SERVICE.md](CONNECT-SERVICE.md#files-of-chat-messages-rollout-pan-7891).

## 4. The production app

**On 2026-12-29 the project of section 2a is used instead** (decision D-17 of the plan), for a test machine in one test space only. Steps 1 to 3 below are for a project in Overdeck's own Workspace. With the project of section 2a:

1. Remove the app from every space except the test space. The test machine is connected with the maker's Google account, so a mention by the maker in any other space would reach that machine.
2. After the operator's yes, set the four values of step 4 in one request with `npx wrangler secret bulk`, so that the Worker restarts once. Tell everybody who is checking on this Worker before and after.
3. Chat API → Configuration: the endpoint becomes `https://connect.overdeck.ai/i/google-chat/events`.
4. Check that the sign-in's client has the redirect `https://connect.overdeck.ai/i/google-chat/callback`.

Another person never connects anything. The connected person mentions the app once in the space, opens **Add people** on the connection and presses **Allow** next to the name. Until then the other person's mention is refused at overdeck.ai and does not reach a machine.

1. Create the project `overdeck-chat` with the same three APIs. Sign-in: "Internal", name `Overdeck`, one web client with the redirect `https://connect.overdeck.ai/i/google-chat/callback`. Create a service account without roles and one key.
2. Chat API → Configuration: name `Overdeck`, avatar `https://overdeck.ai/icon-512.png`, description `Start coding work from Google Chat`, add-on format, the one endpoint `https://connect.overdeck.ai/i/google-chat/events`, spaces on, visible to persons A and B, "Log errors to Logging" **off**, because error logs can hold message data.
3. Turn both key rules of step 7 of the visit on again.
4. `npx wrangler secret put` for the four `GOOGLE_CHAT_*` values in `services/connect`. Delete the local files. `health --expect live` exits 0.
5. To turn the app off: `npx wrangler secret delete GOOGLE_CHAT_CLIENT_ID`.

"Internal" stays until [PAN-7676](https://github.com/eltmon/overdeck/issues/7676). Every Overdeck shows a working **Connect Google Chat** once the secrets are set, and "Internal" makes Google refuse outsiders before anything is stored.

## 5. The live check

On machine G, as person A, with person B off the list at first. The test issue is the one in [FACTORY-LIVE-CHECK.md](FACTORY-LIVE-CHECK.md#rules).

**Results of 2026-12-29** (evidence: `.pan/uat/pan-7721/live-check.md`):

| Step | Result |
| --- | --- |
| 1 Connect | passed at 03:14 UTC. A first try ended on GitHub's 429 |
| 2 Refusal | passed in the space: a clear text, and no request reached machine G. **Not possible in a direct message:** Google offers a second person no direct message with a personal account's app |
| 3 Space | passed: start, private card, click, pull request link, answer and `stop`. The second person saw no card |
| 4 Direct message | passed, the same four |
| 5 Allowed person | not tried, waits for [PAN-7881](https://github.com/eltmon/overdeck/issues/7881) |
| 6 Offline | passed: "Queued" within 9 s, and the message ran by itself as soon as machine G was back |
| 7 Nothing stays | passed: every count is 0, the list of connections is empty, and a direct message gets "Overdeck is not connected here yet.". The maker wrote that message, because the second person cannot. The account object was not read |

One defect: after every start of an issue the thread also says "Your message did not arrive.", which is false ([PAN-7877](https://github.com/eltmon/overdeck/issues/7877)). One wish: the closed card should say what was answered ([PAN-7905](https://github.com/eltmon/overdeck/issues/7905)).

1. **Connect** in Settings → Anywhere → Integrations. The page says "Connected as".
2. **Person B is refused** in a space and in a direct message. Machine G receives nothing.
3. **Space:** a mention starts the issue, the private card's choice answers the question, and the pull request link and a conversation's answer arrive in the thread. `stop` stops a second run. Person B does not see the card.
   Then, for a space without earlier work ([PAN-7895](https://github.com/eltmon/overdeck/issues/7895)): after the first mention person A reads one private line, person B does not see it, and "Needs you" on machine G shows "People to allow". **Add people** lists the people of that space only. Allow nobody. After a second mention nothing new appears.
4. **Direct message:** the same four.
5. **Person B stays off the list.** The operator decided on 2026-12-29 that no model reads another person's message before the owner approves it ([PAN-7881](https://github.com/eltmon/overdeck/issues/7881)), and that approval does not exist yet. So person B only tests the refusal and the recorder. No agent runs on their words, and person B is never put on the list. Person A does not quote person B's messages either, because a quoted text goes along to the model. That an allowed person can start work is checked after that issue is built.
6. **Offline:** stop machine G, mention, read "Queued", start machine G, and the message runs.
7. **Nothing stays:** remove the app from the space, then disconnect. In Cloudflare's Data Studio run only `SELECT COUNT(*)`:
   - on the objects `google-chat:<A>`, `google-chat-route:space-<id>` and `google-chat-route:user-<B>`, for the tables `install`, `allowlist`, `seen_deliveries`, `chat_routes`, `chat_spaces`, `chat_people` and `chat_route`;
   - on person A's account object, for the `google-chat` rows of `integration_installs` and `integration_events`.

   Every count is 0. "No such table" counts as 0, because the objects differ. A direct message by person B then gets "not connected". Without Data Studio, use that answer and an empty `pan integrations list`, and say so in the evidence.
8. **One status line** ([PAN-8249](https://github.com/eltmon/overdeck/issues/8249)). Do this before step 7, on a version with the approval gate. Person B is on the list for this step only. Person B asks a question, and person A approves it. The line "Your message waits for … approval." changes in place to "… approved your message.". The thread has no second line, and person B gets no notification for the change. If Google refuses the change, the first line stays and the answer still comes; write that down as a finding.

## Clean-up

- **Keep the project of section 2a** when the operator will use the app: project, Chat app, sign-in client and key. This was decided on 2026-12-29. Delete only the recorder's redirect address from the client. To delete everything: IAM & Admin → Settings → "Shut down", then remove the app under <https://myaccount.google.com/connections>. A throwaway project, and a person B made for the check, are deleted.
- Switch the app off at overdeck.ai when the yes covered the check only: `npx wrangler secret delete GOOGLE_CHAT_CLIENT_ID`, then `health --expect dark`. The other three values can stay.
- Delete the folder `~/.overdeck/tmp/pan-7721/`. Give the relay address back with `relay-forward.ts release`, then sign G out with `gc pan account logout`.
- In a Workspace, check that both key rules are on.
- Stop machine G by the pid that listens on port 3415, and its agents with `gc tmux -L overdeck-gc kill-server`. Remove G's agent folders from the main `~/.overdeck/agents` ([PAN-7907](https://github.com/eltmon/overdeck/issues/7907)).
- Keep machine G's home and the test repository.
