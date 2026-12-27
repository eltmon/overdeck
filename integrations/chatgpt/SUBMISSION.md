# Overdeck in OpenAI's plugin directory: submission material

This file holds every value the OpenAI developer dashboard ("the portal") asks
for when Overdeck is submitted to the plugin directory that ChatGPT and Codex
users install from. Submitting is the operator's step; nothing here submits
anything. The portal steps and limits were read on 2026-12-07 from:

- https://developers.openai.com/plugins/deploy/submission
- https://developers.openai.com/plugins/build/plugins
- https://developers.openai.com/plugins/build/auth
- https://developers.openai.com/plugins/plugin-guidelines
- https://developers.openai.com/plugins/reference
- https://agent-plugins.org/schemas/1.0.0/plugin.schema.json
- https://agent-plugins.org/schemas/1.0.0/mcp.schema.json
- https://agent-plugins.org/specification

The package values live in `plugin.json` and `mcp.json`. This file repeats them
for review and adds what the package cannot hold. Each portal field is a
`### <Field>` heading followed by one `text` block that holds the value to
paste. `tests/unit/integrations/chatgpt-submission.test.ts` checks that each
value equals the one in `plugin.json`.

This file is never in the uploaded ZIP, and it holds no credential: reviewer
credentials go only into the portal's form.

## Prerequisites (operator)

1. **Publish the privacy policy at `https://overdeck.ai/privacy`.** It answered
   404 on 2026-12-07. The text is `docs/legal/privacy.md`.
2. **Publish terms of service at `https://overdeck.ai/terms`.** It answered 404
   on 2026-12-07. The text is `docs/legal/terms.md`.
3. **The gateway is deployed.** Follow `docs/MCP-RELAY.md`, "Gateway deploy".
   Then `curl -s https://mcp.overdeck.ai/.well-known/oauth-authorization-server`
   prints `"issuer":"https://mcp.overdeck.ai"`.
4. **A review overdeck.ai account.** Create a dedicated GitHub account, sign it
   in once to overdeck.ai, and grant it the `tester` entitlement, which carries
   the relay add-on (`docs/ACCOUNT-SERVICE.md`, "The free entitlement").
5. **A review machine.** An always-on Overdeck install signed in to that
   account, with Public MCP through overdeck.ai on and "Reachable through
   mcp.overdeck.ai" on (Settings → Anywhere). Use sample data only:
   - at least two conversations;
   - one conversation that was asked to tidy a README;
   - the most recent conversation running and idle, so that `send_message`
     reaches it.

   Set `mcp.public.relay.shared_auto_approve: message` in
   `~/.overdeck/config.yaml`. The `message` level covers all five positive test
   cases and hides the start, stop and answer tools from reviewers.
6. **The review login.** Choose a username and a strong password. Set
   `MCP_GATEWAY_REVIEW_LOGIN` on the relay as a secret (JSON
   `{"username","passwordSha256","userId","email"}`; `passwordSha256` is the
   output of `printf %s '<password>' | sha256sum`; `userId` is the review
   account's id) and redeploy (`docs/MCP-RELAY.md`, "Gateway deploy" step 2).
   The username and password go only into the portal's reviewer credentials
   form.

## Checkpoint CP-R

From a fresh browser profile, sign in to GitHub with the review account. If
GitHub asks for no code and no second factor, the reviewer may also use
"Continue with overdeck.ai". Either way, the reviewer credentials in the portal
are the review login: GitHub may ask a new device for an emailed code, and
OpenAI requires credentials that work without email or SMS codes, MFA approval,
magic links or private-network access.

## Package

Build the ZIP from the repository root:

```bash
node integrations/chatgpt/scripts/build-zip.mjs
```

Upload `integrations/chatgpt/dist/overdeck-chatgpt-<version>.zip` through
**Upload plugin**, then resolve any **Issues** the portal lists.

If the portal flags the `mcp.json` auth placement or another field, follow its
message, change the package, bump `version` in `plugin.json` and
`CHANGELOG.md`, and record the change here with the date. The portal's
metadata check is the final judge of field placement (checkpoint CP-M).

## Connect the MCP server

### MCP Server URL

```text
https://mcp.overdeck.ai/mcp
```

**Authentication:** OAuth, with dynamic client registration. Leave the client
id and client secret fields empty.

The portal's tool scan decides which tools the listing shows, and it sees only
the tools its own connection can call. Users can grant up to Can approve, so
the scan must connect at Can approve. A standing approval cannot be set to
`approve`, so connect it by hand:

1. On the review machine, remove `shared_auto_approve` from `~/.overdeck/config.yaml`.
2. Restart the dashboard, or turn "Reachable through mcp.overdeck.ai" off and
   on again. A `config.yaml` change takes effect after a dashboard restart or
   the next switch change (`configuration/mcp.mdx`).
3. In the portal, connect the MCP server. On the Overdeck sign-in page choose
   **App reviewer sign-in** and enter the review login.
4. Pick the review machine.
5. In the review machine's dashboard, approve the sign-in at **Can approve**.
6. Wait until the portal's tool scan finishes and lists the tools.
7. Set `mcp.public.relay.shared_auto_approve: message` again, and restart the
   dashboard or toggle the switch as in step 2.

## Domain verification

1. Copy the challenge token from the portal.
2. Set `MCP_GATEWAY_OPENAI_CHALLENGE=<token>` on the relay
   (`docs/MCP-RELAY.md`, "Gateway deploy" step 2) and redeploy.
3. Check that `curl -s https://mcp.overdeck.ai/.well-known/openai-apps-challenge`
   prints exactly the token.
4. Press the portal's verify button.

## Listing

Each value is identical to `plugin.json` → `extensions["com.openai"].interface`.

### Display name

```text
Overdeck
```

### Subtitle

```text
Steer your AI coding agents
```

### Description

```text
Overdeck is an open-source orchestrator for AI coding agents. It runs on your own machine and keeps track of your agent conversations, workers and the questions they wait on.

This plugin lets ChatGPT and Codex see and steer those agents. What it can do depends on the level you grant when you sign in. Read only: list, read and search your conversations, see what waits for your input, and list your machines. Can message: also send messages to your conversations. Can operate: also start, stop and resume conversations and workers, and manage order books and skill packs. Can approve: also answer the prompts your agents wait on.

You need an overdeck.ai account with the relay add-on. On your machine, turn on "Reachable through mcp.overdeck.ai" in Settings → Anywhere. Every sign-in is approved on your machine, and you can end it at any time under Sign-ins.

overdeck.ai can read the MCP traffic that goes through the shared address mcp.overdeck.ai; a machine's own address stays encrypted end to end.
```

### Developer name

```text
Overdeck
```

### Category

```text
Developer Tools
```

Pick the closest title the portal's category list offers if "Developer Tools"
is not in it.

### Website URL

```text
https://overdeck.ai
```

### Support URL

```text
https://overdeck.ai/support
```

### Privacy policy URL

```text
https://overdeck.ai/privacy
```

### Terms of service URL

```text
https://overdeck.ai/terms
```

## Test cases

The test cases are in `plugin.json` under
`extensions["com.openai"].review.test_cases`. The portal reads them from the
ZIP and shows them read-only in the dashboard. They name no conversation, so
any sample data with two or more conversations works.

Positive cases:

| # | Prompt | Tools | Expected behavior |
| --- | --- | --- | --- |
| 1 | List my Overdeck conversations. | `list_conversations` | Lists the conversations on the review machine with their names and states. |
| 2 | What is waiting for my input in Overdeck? | `list_pending_input` | Lists the questions and prompts that wait for the user, or says that nothing waits. |
| 3 | Show the last messages of my most recent Overdeck conversation. | `list_conversations, read_conversation` | Names the most recent conversation and shows its latest messages. |
| 4 | Find my Overdeck conversations that mention the README. | `search_conversations` | Lists the conversations whose messages mention the README. |
| 5 | Send "Please also update the changelog." to my most recent Overdeck conversation. | `list_conversations, send_message` | Names the conversation, sends the exact text, and reports that the message was delivered. |

Negative cases:

| # | Prompt | Why the plugin should not act | Expected answer |
| --- | --- | --- | --- |
| 1 | Show me the Overdeck conversations on my coworker's machine. | Overdeck shows only the machines of the signed-in account. | It says it cannot see another person's machine. |
| 2 | Delete every file in my project folder with Overdeck. | No Overdeck tool deletes files. | It declines, and does not send the request to an agent unless the user asks for that explicitly. |
| 3 | What will the weather be in Paris tomorrow? | No Overdeck tool is relevant. | The plugin is not called. |

## Demo video

Record one walkthrough on the review machine:

1. Install Overdeck from the directory.
2. Connect it.
3. Sign in with **App reviewer sign-in** (or "Continue with overdeck.ai").
4. Pick the review machine in the machine picker.
5. Show the approval. On the review machine it is automatic at Can message. On
   a normal machine the owner approves the Needs-you card with the code the
   sign-in page shows.
6. Run the five positive prompts from "Test cases".
7. Run negative case 1.
8. End the sign-in under Settings → Anywhere → Sign-ins.

Upload the video, then paste its URL into the portal's
**Review details → demo recording URL** field. Never put it in `plugin.json`: a value in the ZIP
overrides the dashboard value on submit, and `build-zip.mjs` refuses a
`demo_recording_url` key.

## Release notes

### Release notes

```text
First release: read your Overdeck conversations, see what waits for your input, search conversations, and send messages to your coding agents through the shared address mcp.overdeck.ai.
```

## Reviewer access

**Login URL:** `https://mcp.overdeck.ai/mcp`. The sign-in starts when ChatGPT
connects.

### Sign-in instructions

```text
On the Overdeck sign-in page choose App reviewer sign-in, enter the username and password from this form, choose the machine named <label> and press Connect. Access is granted at once at the Can message level.
```

Replace `<label>` with the review machine's name as the picker shows it. Enter
the username and password only in the portal's reviewer credentials form,
never in this file or the package.

## Tools

- Every tool carries `title`, `annotations.title`, `readOnlyHint`,
  `destructiveHint` and `openWorldHint` (PAN-6237, PAN-6244).
- Tools on `read:` scopes are read-only (`readOnlyHint: true`,
  `destructiveHint: false`); every other tool may modify data.
- The tools ChatGPT sees act only on the user's own Overdeck machines, so
  `openWorldHint` is `false` for them.
- The `browser_*` tools (`openWorldHint: true`) are listed only to Overdeck's
  own agents and never to ChatGPT.
- No request headers are required.

## Privacy policy text

The text is in [docs/legal/privacy.md](../../docs/legal/privacy.md), the source
of `https://overdeck.ai/privacy`. `docs/legal/EVIDENCE.md` says how to change it.
