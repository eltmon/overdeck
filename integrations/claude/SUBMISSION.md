# Overdeck in the Claude directory: submission material

This file holds every value the Claude directory submission portal asks for,
so the operator can paste them in. Submitting is the operator's step; nothing
here submits anything. The portal steps and limits were read from
https://claude.com/docs/connectors/building/submission and
https://claude.com/docs/connectors/building/authentication.md on 2026-12-06.

Each portal field is a `### <Field>` heading followed by one `text` block that
holds the value to paste. `tests/unit/integrations/claude-submission.test.ts`
checks the lengths and the URL pattern.

## Prerequisites (operator)

1. **Publish the privacy policy at `https://overdeck.ai/privacy`.** It answered
   404 on 2026-12-06, and the portal needs a working privacy policy URL. The
   policy must cover data collection, usage and storage, third-party sharing,
   retention, and a contact. The facts it must state:
   - Overdeck runs on the user's own machine; the MCP server is that machine.
   - The overdeck.ai relay forwards encrypted TLS. It sees the hostname, the
     assistant's IP address, timing and byte counts, and cannot read MCP
     traffic (`docs/MCP-RELAY.md`).
   - The overdeck.ai account service stores the user's GitHub login
     (`docs/ACCOUNT-SERVICE.md`).
   - Anonymous telemetry, as `docs/TELEMETRY.md` describes it.
2. **A reviewer machine.** An Overdeck machine that the reviewer can reach, with
   "Public MCP through overdeck.ai" switched on and the relay online.
3. **A person to approve the reviewer's sign-in.** Each sign-in shows an
   approval code that the machine's owner approves (see Reviewer notes).
4. **The Verified label.** A listing with a URL pattern is published only once
   it has the Verified label. Anthropic assigns it; there is no application for
   it. Expect a longer review.

## Connection

Choose **URL pattern** ("Users connect to different URLs"): every Overdeck
machine has its own relay address, and each user enters their own.

### URL pattern

```text
^https://[a-z0-9-]+\.mcp\.overdeck\.ai/mcp$
```

Claude lowercases the host before it matches, so the pattern uses lowercase
only. Relay labels today are 12 lowercase letters and digits; the pattern also
allows hyphens so that a chosen label needs no second submission.

Tailscale Funnel addresses (`https://<machine>.<tailnet>.ts.net:8443/mcp`) do
not match. Those users add Overdeck as a custom connector instead
(`configuration/bots.mdx`, "### Claude").

## Authentication

Authentication is **Required**. The method is OAuth 2.1 with dynamic client
registration:

- The 401 answer to an unauthenticated `POST /mcp` carries
  `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"`
  (`src/dashboard/server/routes/mcp.ts`).
- The authorization-server metadata names `registration_endpoint`
  `<issuer>/oauth/mcp/register`, `token_endpoint_auth_methods_supported: ["none"]`
  and PKCE `S256` (`src/lib/mcp/oauth-flow.ts`, `authorizationServerMetadata`).
- Claude's redirect URI `https://claude.ai/api/mcp/auth_callback` is accepted,
  because any `https:` redirect URI registers (`oauth-flow.ts`,
  `redirectUriProblem`).
- Anthropic-held credentials cannot be used with a URL pattern, and Overdeck
  does not need them: Claude registers itself.

## Tools

- Every tool carries a `title`, `annotations.title`, `readOnlyHint` and
  `destructiveHint` (PAN-6237). Tools that only read carry
  `readOnlyHint: true`; tools that send, start, change or answer carry
  `readOnlyHint: false` and `destructiveHint: true`.
- The hints follow the token scope: `read:state` and `read:conversations` tools
  are read-only; `tell`, `operate` and `approve` tools may modify data.
- The portal syncs the tool list that the connecting token can see. Connect at
  the **Can approve** level when syncing, so that every hosted-assistant tool is
  listed.
- Reading and writing are separate tools; no tool does both.
- Every tool name is at most 64 characters.

## Listing

### Server name

```text
Overdeck
```

### One-liner

```text
See and steer your Overdeck coding agents from Claude: read conversations, answer waiting prompts, and send messages.
```

### Description

```text
Overdeck is an open-source orchestrator for AI coding agents that runs on your own machine. This connector lets Claude reach that machine through its public MCP address.

With it, Claude can list and read your Overdeck conversations, search them, show the prompts and questions that wait for you, and report plan usage. With more access, Claude can send a message to a conversation, start, stop or resume conversations and workers, schedule messages, link pull requests to conversations, and manage order books and skill packs. At the highest level, Claude can answer permission prompts and questions for you.

Access comes in four levels: Read only, Can message, Can operate and Can approve. You choose the level when you approve the sign-in, and every sign-in is approved on your machine by you: the sign-in page shows a code that you confirm in Overdeck's dashboard. You can end a sign-in at any time from Overdeck.

The connection goes from Claude to your machine through the overdeck.ai relay, which forwards encrypted traffic and cannot read it. Your conversations stay on your machine.
```

### Categories

```text
Developer tools
Productivity
```

Pick the closest names the portal offers; Anthropic does not publish the list.

### Slug

```text
overdeck
```

The slug is permanent once the listing is published.

### Documentation URL

```text
https://docs.overdeck.ai/configuration/bots#claude
```

### Privacy policy URL

```text
https://overdeck.ai/privacy
```

### Support contact

```text
https://overdeck.ai/support
```

### Icon

```text
apps/desktop/resources/icon.png
```

The file is a 512×512 PNG in this repository. The portal documents no size.

## Use cases

- **Primary use cases:** check what your coding agents are doing while away
  from the computer; answer a permission prompt or a question an agent is
  waiting on; send a follow-up instruction to a running conversation; start a
  conversation or a worker for a new task.
- **What users need before connecting:** an Overdeck machine, an overdeck.ai
  account with the relay add-on, and Settings → Anywhere → "Public MCP through
  overdeck.ai" switched on. The Connect a bot dialog shows the machine's URL.
- **Reads and writes:** the connector reads conversations, pending input, plan
  usage and order books, and, at the access level the user grants, writes
  messages, starts and stops agents, and answers prompts.

## Company

- Company: Overdeck, https://overdeck.ai
- Primary contact for review updates: the operator enters it in the portal. It
  is not recorded in this repository.

## Data handling

- The server is the user's own machine (an own API, not a third-party data
  service). Overdeck operates no store of the user's conversations.
- The connector handles no personal health data and serves no sponsored
  content.

## Reviewer notes

The reviewer needs a reachable Overdeck machine and a person to approve the
sign-in. When Claude connects, the sign-in page shows an approval code. The
machine's owner checks that the code matches and approves it in the dashboard's
Needs-you card (or runs `pan mcp oauth approve <code> --level <level>`). Please
arrange a time by email so that someone is there to approve it. No credentials
are entered in the portal.

Suggested test prompts:

- "List my Overdeck conversations."
- "What is waiting for my input?"

## Compliance

The portal asks for seven acknowledgments; Anthropic publishes their topics but
not their wording. Each line names the topic and how Overdeck meets it.

1. **Directory guidelines:** the listing follows the Anthropic Software
   Directory Policy; the tools are what this file describes.
2. **First-party API usage:** the connector calls only the user's own Overdeck
   machine, never a third-party API on the user's behalf.
3. **Financial transactions:** no tool moves money or makes purchases.
4. **AI media generation:** no tool generates images, audio or video.
5. **Prompt injection:** no tool description asks the model to ignore or
   override instructions; the text tools return is the user's own conversation
   data, and every write needs the access level the user approved.
6. **Conversation data collection:** the connector does not collect or store
   Claude conversation data; requests reach only the user's machine.
7. **Public documentation:** https://docs.overdeck.ai/configuration/bots#claude
   documents the connector, and the source is public at
   https://github.com/eltmon/overdeck.
