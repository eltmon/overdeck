# Where the legal texts come from

`docs/legal/privacy.md` and `docs/legal/terms.md` are the source of `https://overdeck.ai/privacy` and `https://overdeck.ai/terms`. This page holds the proof for every sentence, so that a change of the code and a change of the text go together.

The texts are not legal advice, and no lawyer has checked them.

## How it works

Every text block ends with an id in a comment, such as `<!-- P12 -->`. An id is never used for another statement: a new block gets the next free number. Each id has one row below. The kind says who vouches for it:

- `code`: the file and symbol that make the sentence true.
- `provider`: a public page of the company that makes it true.
- `operator`: a promise or a term. Only the operator can approve it.

`overdeck-landing:` stands for a file in the repository `eltmon/overdeck-landing`.

## How to change a text

1. Change the block and its row here. A change in what we store or how long is a change of the code first.
2. Run `npx vitest run tests/unit/docs/legal-pages.test.ts`.
3. Change the date at the top. Show the operator every changed block; it goes online only after their yes.
4. Run `node scripts/render-legal.mjs docs/legal/privacy.md` and put the output into `site/privacy/index.html` of `eltmon/overdeck-landing` (terms: `site/terms/index.html`).
5. After the deploy, `node scripts/render-legal.mjs --check https://overdeck.ai/privacy docs/legal/privacy.md` must print `ok`.

For a release, give every merge since the last one a row in a table "What changed since <version>", if it touches `src`, `services`, `packages`, `apps` or `scripts`. The answer is **yes** when a company, a person or a computer receives something that no block names, when somebody new can read it, or when a sentence of the policy is not true any more; else **no**.

## Privacy policy

| Id | Kind | Where it is proved | What a removal does |
| --- | --- | --- | --- |
| P1 | operator | The day of publication; approved by the operator on 2026-12-27. The day for the blocks about files (PAN-7891) approved by the operator on 2026-12-29. The day for the blocks of the release after 0.104.1: 2027-01-01 (PAN-8402); the release list sets it again when the release is on another day. | Nothing to remove. |
| P2 | code | This table; every stored table is listed below it. | Nothing to remove. |
| P3 | operator | Named by the operator on 2026-12-27. | Nothing to remove. |
| P4 | operator | Named by the operator on 2026-12-27; mail tested in both directions on 2026-12-28. | Nothing to remove. |
| P5 | code | `docs/ACCOUNT-SERVICE.md`, `docs/CONNECT-SERVICE.md` | Nothing to remove. |
| P6 | code | overdeck-landing:site/support/index.html | Nothing to remove. |
| P7 | code | No table in the list below holds them; the sealed exceptions are `services/connect/src/integrations/account-store.ts` `integration_events` and `services/connect/src/inbox.ts` `inbox_events`. | Not on overdeck.ai, so nothing to remove. |
| P8 | code | `docs/ANYWHERE-ARCHITECTURE.md`, `docs/SHARED-SESSIONS.md`, `docs/MCP-RELAY.md`; an outside agent that may ask a bot: `src/lib/fleet/serve-publish.ts` `publishServe`, `src/lib/fleet/serve-receive.ts` `receiveServe`; the words about it approved by the operator on 2027-01-01 (PAN-8352, answer `q-04f2ed7b`); a chat app, an account or tool of a bot, and people or computers that ask a bot: `src/dashboard/server/services/managed-bots/messengers-door.ts`, `src/dashboard/server/services/managed-bots/apps-providers.ts`, `src/dashboard/server/services/managed-bots/rooms-posts.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See the section of each feature. |
| P9 | code | `configuration/harnesses.mdx`; Slack, Linear and Google Chat requests start such an agent on the machine: `docs/CONNECT-SERVICE.md` `What a message does`; another chat app, a person who asks a bot and the event of a rule: `src/dashboard/server/services/managed-bots/messengers-door.ts`, `src/dashboard/server/services/managed-bots/rooms-posts.ts`, `src/dashboard/server/services/managed-bots/automation-events.ts` `receive`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Ask the provider; Overdeck has no copy on overdeck.ai. |
| P10 | code | `services/account/migrations/0001_init.sql` `users` | `services/account/src/deletion.ts` `runDeletionJob` deletes the row. |
| P11 | code | `services/account/migrations/0001_init.sql` `devices`, `services/account/src/devices.ts` `revokeDevice` | Removing a device marks it; the hourly cleanup deletes it later (see "How long we keep it"). |
| P12 | code | `services/account/src/device-flow.ts` `requestPlace`, `services/account/migrations/0005_device_grant_place.sql` `device_grants`, `services/account/migrations/0012_sign_in_confirmation.sql` `sign_in_confirmations` | Deleted when the sign-in finishes, or by the hourly cleanup after it expires. |
| P13 | code | `services/account/migrations/0007_open_signup.sql` `grants`, `services/account/src/grants.ts`, `addGrant` | `services/account/src/deletion.ts` `requestDeletion` deletes the row. |
| P14 | code | `services/account/migrations/0001_init.sql` `pending_attempts` | Hourly cleanup, `services/account/src/maintenance.ts` `RETENTION.pendingAttemptsMs`. |
| P15 | code | `services/account/migrations/0013_orgs.sql` `orgs`, `org_members`, `org_projects`, `org_access`, `org_invitations`, `org_events` | Account deletion removes membership, access and invitations; `services/account/src/forget-accounts.ts` `forgetDeletedAccounts` removes the ids from the rest, and a team without members goes whole. |
| P16 | code | `services/account/src/rate-limit.ts` `clientKey`, `LIMITS`, `services/account/migrations/0001_init.sql` `rate_limits`, `services/account/src/mcp-relay-api.ts` | Hourly cleanup, `services/account/src/maintenance.ts` `purgeRateLimits`. |
| P17 | code | `services/account/src/github.ts` `GITHUB_SCOPE`, `exchangeCode`, `services/account/src/github-callback.ts` | Nothing stored. |
| P18 | code | `services/account/src/routes.ts`, `services/account/src/entitlement.ts` `entitlementFor` | Nothing to remove. |
| P19 | code | `services/account/src/crypto.ts` `sha256Hex`; the hash columns in `services/account/migrations/0001_init.sql`, `services/account/migrations/0002_account_page.sql` and `services/account/migrations/0011_gateway_codes.sql` | Nothing to remove. |
| P20 | code | The rows of those sections. | See there. |
| P21 | code | `services/connect/src/directory-store.ts` `machines` | `services/connect/src/directory-state.ts` `removeMachine` deletes the row. |
| P22 | code | `services/connect/src/directory-store.ts` `clients`, `client_activities`, `activity_reports`, `services/connect/src/protocol.ts` `node`, `src/lib/push/live-activity-sender.ts` `push-activity` | `services/connect/src/client-state.ts` `forget-client` (sent by the phone or the bot) and `forget-device` (sent when it is revoked, `services/account/src/directory-forget.ts`) delete the rows. |
| P23 | code | `services/connect/src/relay-meter.ts`, `services/connect/src/directory-store.ts` `relay_usage`, `services/connect/src/turn-mints.ts` `TURN_MINT_WINDOW_MS`, table `turn_mints` | The byte counts are deleted with the account, the requests at a later request or with the account. |
| P24 | code | `services/connect/src/prefs-state.ts`, `services/connect/src/directory-store.ts` `held_prefs`, `services/connect/src/client-state.ts` `forget-device`, `services/account/src/directory-forget.ts` `forgetInDirectory` | Deleted when the machine confirms them, when the phone signs out online or is revoked, or with the machine or the account. |
| P25 | code | `services/connect/src/inbox.ts` `inbox_events`, `intake` | Deleted when the machine confirms them, or after the hold time. |
| P26 | code | `services/connect/src/log.ts` `logFrame` | Not removed one by one. |
| P27 | code | `docs/CONNECT-SERVICE.md` | Nothing to remove. |
| P28 | code | `docs/ANYWHERE-ARCHITECTURE.md` `Server to server, over a secure channel`, `services/connect/src/turn.ts`, `packages/contracts/src/sharing.ts` `SignalData`, `services/connect/src/directory-state.ts` `signal` | Nothing to remove. |
| P29 | code | `services/connect/src/push/apns.ts` `sendApns`, `apnsActivityBody`, `services/connect/src/push/fcm.ts` `sendFcm`, `services/connect/src/push/fcm.ts` `fcmBody` | Not stored after delivery. |
| P30 | code | `services/connect/src/inbox.ts` `intake`, `services/connect/src/seal.ts` `sealTo` | See above. |
| P31 | code | `services/connect/src/directory-state.ts` `removeMachine`, `services/connect/src/client-state.ts` `forget-client`, `services/account/src/devices.ts` `revokeDevice`, `src/lib/mcp/connector/pair.ts` `forget-client`, `services/connect/src/turn-mints.ts` `reserveTurnMint`, `services/connect/src/client-state.ts` `forget-device`, `services/account/src/directory-forget.ts` `forgetInDirectory`, `forgetRevokedDevices`, `src/lib/mcp/connector/channel-api.ts` `REMOVED_AFTER_MS`, `src/lib/mcp/connector/serve.ts` `onRemoved` | See the text. |
| P32 | code | `packages/contracts/src/connect.ts` `INBOX_HOLD_MS`, `services/connect/src/inbox.ts` `expire`, started by `services/connect/src/directory.ts` `alarm` | An alarm deletes them. |
| P33 | code | `packages/contracts/src/connect.ts` `APPROVAL_TTL_MS`, `services/connect/src/directory-state.ts` `pruneApprovals` | Deleted at the next message. |
| P34 | code | `services/connect/src/directory-state.ts` `toDirectoryMachines`, `services/connect/src/push/deliver.ts` `deliverPush` | Nothing to remove. |
| P35 | code | `services/account/src/account-page/actions.ts`, `apps/mobile/src/shell/signOut.ts` `signOut`, `src/lib/mcp/connector/pair.ts` `forget-client`, `services/account/src/directory-forget.ts` `forgetInDirectory` | Deletes the rows named above. |
| P36 | code | `services/connect/src/integrations/install-base.ts` `install`, `allowlist`, `packages/contracts/src/connect.ts` `INTEGRATION_ALLOWLIST_MAX` | `services/connect/src/integrations/install.ts` `uninstall` deletes all of it. |
| P37 | code | `services/connect/src/integrations/install.ts` `install`, `refresh` | Ended at Linear and deleted. |
| P38 | code | `services/connect/src/integrations/account-store.ts` `integration_events`, `intake` | Deleted when the machine confirms them, or after the hold time. |
| P39 | code | `services/connect/src/integrations/install-base.ts` `seen_deliveries`, `recordSeen`, `services/connect/src/integrations/install-expiry.ts` `expireRows` | Deleted by the alarm after 24 hours, or with the connection. |
| P40 | code | `services/connect/src/integrations/install.ts` `event`, `postStatus`, `STATUS_TEXT` | Nothing to remove. |
| P41 | code | `services/connect/src/integrations/token-crypto.ts` `encryptToken`, `docs/CONNECT-SERVICE.md` `INTEGRATION_TOKEN_KEYS` | Nothing to remove. |
| P42 | code | `services/connect/src/integrations/account-store.ts` `intake`, `services/connect/src/seal.ts` `sealTo` | Nothing to remove. |
| P43 | code | `packages/contracts/src/connect.ts` `INTEGRATION_HOLD_MS`, `services/connect/src/integrations/account-store.ts` `expire`, `integrationAlarm`; `services/connect/src/integrations/install-expiry.ts` `RECONNECT_TTL_MS`, `services/connect/src/integrations/install-base.ts` `endUnrenewed` | An alarm deletes the connection 30 days after the refusal, and waiting requests. |
| P44 | code | `services/connect/src/integrations/install-base.ts` `seenBefore`, `services/connect/src/integrations/install-expiry.ts` `expireRows`, `services/connect/src/integrations/account-store.ts` `INTEGRATION_STATE_TTL_MS`, `integration_states`, `purgeStates`, `services/connect/src/integrations/account-store.ts` `integrationAlarm` | Ids: deleted by the alarm after 24 hours, or with the connection. Unfinished installation: deleted by the alarm after 15 minutes. |
| P45 | code | `services/connect/src/integrations/account-store.ts` `integrationEvent`, `services/connect/src/integrations/install.ts` `post`, `src/dashboard/server/services/linear-mirror-service.ts`, `src/dashboard/server/services/factory-linearUpdates.ts` `mirrorLinear`, `src/dashboard/server/services/linear-conversation-relay.ts`; the answers of bots with names and text of files: `src/dashboard/server/services/managed-bots/routes-reply.ts`, `src/dashboard/server/services/managed-bots/routes-rooms.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Nothing to remove. |
| P46 | code | `services/connect/src/integrations/install.ts` `uninstall`, `services/connect/src/integrations/linear-api.ts` `revokeToken` | Deletes record, tokens, allowlist and waiting requests. |
| P47 | code | `services/connect/src/integrations/install.ts` `revoked`, `probeRevoked`; `services/connect/src/integrations/install-expiry.ts` `RECONNECT_TTL_MS`, `services/connect/src/integrations/install-base.ts` `endUnrenewed` | Deleted when Linear confirms the end of our access. In status `reconnect` an alarm deletes the connection 30 days after the refusal. When Linear does not answer the check, it stays. |
| P48 | code | `services/connect/src/integrations/install-base.ts` `install`, `allowlist`, `services/connect/src/integrations/slack-install.ts` `install` | `services/connect/src/integrations/slack-install.ts` `uninstall` deletes all of it. |
| P49 | code | `services/connect/src/integrations/slack-install.ts` `install` | Deleted with the record. |
| P50 | code | `services/connect/src/integrations/account-store.ts` `integration_events`, `intake`, `packages/contracts/src/factory-bridge.ts` `slackThreadKey`; Slack's own event is forwarded as it is, with its `files` and its `attachments`, which hold a shared message: `services/connect/src/integrations/slack-routes.ts` `slackEvents`, `packages/contracts/src/chat-quotes.ts` `slackQuoteFacts` | Deleted when the machine confirms them, or after the hold time. |
| P51 | code | `services/connect/src/integrations/slack-install.ts` `slack_threads`, `SLACK_THREADS_MAX`, `services/connect/src/integrations/install-base.ts` `seen_deliveries`, `services/connect/src/integrations/install-expiry.ts` `expireRows` | Deleted by the alarm after 30 days (thread ids) or 24 hours (message ids), or with the connection. |
| P52 | code | `services/connect/src/integrations/slack-routes.ts` `slackEvents`, `packages/contracts/src/factory-bridge.ts` `readSlackEvent`, `services/connect/src/integrations/slack-install.ts` `event`, `services/connect/src/log.ts` `logFrame` | Never stored. |
| P53 | code | `services/connect/src/integrations/slack-install.ts` `event`, `SLACK_STATUS_TEXT` | Nothing to remove. |
| P54 | code | `services/connect/src/integrations/token-crypto.ts` `encryptToken`, `services/connect/src/integrations/slack-install.ts` `currentToken` | Nothing to remove. |
| P55 | code | `services/connect/src/integrations/account-store.ts` `intake`, `services/connect/src/seal.ts` `sealTo` | Nothing to remove. |
| P56 | code | `packages/contracts/src/connect.ts` `INTEGRATION_HOLD_MS`, `services/connect/src/integrations/account-store.ts` `expire`, `integrationAlarm`; `services/connect/src/integrations/install-expiry.ts` `RECONNECT_TTL_MS`, `services/connect/src/integrations/install-base.ts` `endUnrenewed` | An alarm deletes the connection 30 days after the refusal, and waiting messages. |
| P57 | code | `services/connect/src/integrations/install-expiry.ts` `SLACK_THREAD_TTL_MS`, `expireRows`, `services/connect/src/integrations/slack-install.ts` `isBound`, `bind`, `services/connect/src/integrations/install-base.ts` `seenBefore` | Deleted by the alarm after 30 days (thread ids) or 24 hours (message ids), or with the connection. |
| P58 | code | `services/connect/src/integrations/account-store.ts` `integrationEvent`, `services/connect/src/integrations/slack-install.ts` `send`, `src/dashboard/server/services/slack-asks.ts`, `src/dashboard/server/services/slack-web-api.ts` `postDirect`, `src/dashboard/server/services/chat-thread-relay.ts`, `src/dashboard/server/services/slack-thread-relay.ts`, `src/dashboard/server/services/chat-ask-watch.ts` `create`, `src/dashboard/server/services/chat-asks.ts` `finishEdit`; wording approved by the operator on 2026-12-29 (PAN-7905, answer `od-aadde11d`); messages that a conversation prepares (PAN-8348): `src/dashboard/server/services/chat-prepared-messages.ts` `PreparedMessages`, `src/dashboard/server/services/approval-kept-answers.ts` `keepPrepared`; the words about them approved by the operator on 2026-12-31 (PAN-8352, answer `q-754aa366`); messages that go out after a countdown (PAN-8410): `src/dashboard/server/services/approval-outgoing.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`); reactions (PAN-8485, words not approved yet): `src/dashboard/server/services/chat-reactions.ts`, `src/dashboard/server/services/slack-thread-relay.ts` `slackReactionPort`; questions of a connected conversation and the setting (PAN-8481, words not approved yet): `src/dashboard/server/services/chat-ties.ts` `tiedWork`, `src/dashboard/server/services/chat-ask-watch.ts` `tellThread`, `src/lib/integrations/outgoing-settings.ts` `showsQuestionsInSharedPlaces` | Nothing to remove. |
| P59 | code | `src/dashboard/server/services/slack-web-api.ts` `readThread`, `SLACK_THREAD_LIMIT`; a shared message: `packages/contracts/src/chat-quotes.ts` `slackQuoteFacts`, `src/dashboard/server/services/factory-slack.ts` `quoteOf`, `src/dashboard/server/services/chat-request.ts` `quoteParts` | Kept in the conversation on your computer; delete it there. |
| P60 | code | `services/connect/src/integrations/slack-install.ts` `uninstall`, `wipe`, `services/connect/src/integrations/slack-api.ts` `uninstallSlackApp` | Deletes record, token, allowlist, thread ids and waiting messages. |
| P61 | code | `services/connect/src/integrations/slack-routes.ts` `removalOf`, `services/connect/src/integrations/slack-install.ts` `revoked` | The same as above. |
| P62 | code | `services/connect/src/integrations/jira-install.ts` `install`, `NO_NAME`, `NO_ACCOUNT_ID`, `jira_meta`, `services/connect/src/integrations/jira-routes.ts` `jiraWorkspaceId` | `services/connect/src/integrations/jira-install.ts` `uninstall` deletes tokens and site; a counter without personal data stays. |
| P63 | code | `services/connect/src/integrations/jira-install.ts` `refresh`, `docs/CONNECT-SERVICE.md` `Personal data (PAN-6978)` | Nothing to remove. |
| P64 | code | `services/connect/src/integrations/token-crypto.ts` `encryptToken`, `services/connect/src/integrations/jira-install.ts` `refusal` | Nothing to remove. |
| P65 | code | `services/connect/src/integrations/jira-install.ts` `uninstall`, `services/connect/src/integrations/account-store.ts` `forgetIntegrationMachine`, `integrationAlarm`, `uninstallAllIntegrations`; `services/connect/src/integrations/install-expiry.ts` `RECONNECT_TTL_MS`, `services/connect/src/integrations/install-base.ts` `endUnrenewed` | Deletes tokens and site. An alarm does it 30 days after the refusal. |
| P66 | code | `services/connect/src/integrations/account-store.ts` `answer`, `src/dashboard/server/services/jira-comments.ts` `renderStatus`, `renderQuestion`, `renderResult`, `configuration/issue-trackers.mdx` `remote link`; your answer as a comment: `src/lib/tracker/issue-comment.ts` `commentOnIssue`, `src/dashboard/server/services/agent-question-route.ts` `answerComment`; the words about it approved by the operator on 2027-01-01 (PAN-8352, answer `q-04f2ed7b`) | Nothing to remove. |
| P67 | code | `configuration/issue-trackers.mdx` `Disconnect`, `services/connect/src/integrations/jira-install.ts` `uninstall` | Deletes our copy only. |
| P68 | code | `configuration/github-app.mdx` `private-key.pem`, `services/account/migrations/0001_init.sql` `users` | Delete the App on GitHub and its folder on your computer. |
| P69 | code | `docs/EXTERNAL-EVENT-STREAM.md`, `configuration/github-app.mdx`, `src/dashboard/server/services/github-mirror-service.ts` `renderStatus`, `renderQuestion`, `src/lib/forge.ts` `createReviewArtifact`; your answer as a comment: `src/lib/tracker/issue-comment.ts` `commentOnIssue`, `src/dashboard/server/services/agent-question-route.ts` `answerComment`; the words about it approved by the operator on 2027-01-01 (PAN-8352, answer `q-04f2ed7b`); the answers and reviews of bots: `src/dashboard/server/services/managed-bots/routes-reply.ts`, `src/dashboard/server/services/managed-bots/routes-rooms.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`); reactions (PAN-8485, words not approved yet): `src/dashboard/server/services/factory-github.ts` `gitHubReactionPort` | Nothing to remove. |
| P70 | code | `configuration/github-app.mdx` `What smee.io can see` | Not on overdeck.ai. |
| P71 | code | `services/connect/src/inbox.ts` `KEPT_HEADERS`, `intake`, `expire`, `configuration/triggers.mdx` `What the inbox can see` | An alarm deletes them. |
| P72 | code | `configuration/github-app.mdx`, `configuration/triggers.mdx` `Removing the trigger`, `services/connect/src/inbox.ts` `inboxes` | Deletes the inbox and its events. |
| P73 | code | `docs/MCP-RELAY.md` `What overdeck.ai can read`, `services/mcp-relay/src/gateway/mcp-forward.ts`, `services/mcp-relay/src/log.ts` `LogFields` | Never stored. |
| P74 | code | `services/mcp-relay/src/relay.ts`, `docs/MCP-RELAY.md` `What overdeck.ai can read`, `services/mcp-relay/src/dispatch.ts`, `services/mcp-relay/src/control-tls.ts` | Never stored. |
| P75 | code | `services/account/src/mcp-gateway.ts` `GATEWAY_CODE_TTL_MS`, `services/account/migrations/0011_gateway_codes.sql` `gateway_codes`, `services/account/src/maintenance.ts` `runMaintenance` | Deleted at use or by the cleanup. |
| P76 | code | `services/mcp-relay/src/gateway/flows.ts`, `services/mcp-relay/src/gateway/seal.ts` `wrapToken`, `services/mcp-relay/src/gateway/id-token.ts` | Leaves memory after use or expiry; ask the assistant for its copy. |
| P77 | code | `services/account/migrations/0009_mcp_hostnames.sql` `mcp_hostnames`, `services/account/src/mcp-hostnames.ts` `releaseHostnamesForUser` | Marked as released; the row stays, and `services/account/src/forget-accounts.ts` `forgetDeletedAccounts` removes the ids with the account. |
| P78 | code | `services/mcp-relay/src/log.ts` `LogFields`, `docs/MCP-RELAY.md` `Logs` | Not removed one by one. |
| P79 | code | `services/mcp-relay/src/gateway/upstream.ts` `tls.connect`, `services/account/src/mcp-gateway.ts`, `services/account/migrations/0011_gateway_codes.sql` `code_hash` | Nothing to remove. |
| P80 | code | `services/mcp-relay/src/gateway/flows.ts` `FLOW_TTL_MS`, `CODE_TTL_MS`, `SWEEP_INTERVAL_MS`, `services/account/src/mcp-hostnames.ts` `releaseHostnamesForUser`, `services/mcp-relay/fly.toml`, `services/account/src/forget-accounts.ts` `forgetDeletedAccounts` | See the text. |
| P81 | code | `services/mcp-relay/src/gateway/sign-in.ts`, `services/mcp-relay/src/gateway/limits.ts` | Nothing to remove. |
| P82 | code | `services/mcp-relay/fly.toml`, `services/mcp-relay/src/gateway/mcp-forward.ts`, `services/account/wrangler.jsonc` | Nothing to remove. |
| P83 | code | `configuration/mcp.mdx` `Sign-ins` | Ends the tokens; the hostname row stays, without ids after an account deletion. |
| P84 | code | `services/share/src/room-state.ts` `RoomRecord` (`relay`: whether the session may use the relay), `ParticipantRecord`, `services/share/src/room.ts` `STORAGE_KEY`, `src/dashboard/server/routes/shares.ts` `conversationId` | `services/share/src/room.ts` `deleteAll` empties the room. |
| P85 | code | `docs/SHARED-SESSIONS.md` `Rooms and the lobby` | Nothing to remove. |
| P86 | code | `docs/SHARED-SESSIONS.md` `What it is`, `services/share/src/turn.ts` `STUN_ONLY_ICE_SERVERS`, `services/share/src/room.ts` `sendIceServers` (no relay without the plan of the host) | Never stored. |
| P87 | code | `services/share/src/room-state.ts` `HOST_RECONNECT_WINDOW_MS`, `services/share/src/room.ts` `deleteAll`, started by an alarm | Deletes the room. |
| P88 | code | `services/share/src/room-state.ts` `onViewerFrame`, `snapshot`, `docs/SHARED-SESSIONS.md`, `services/share/web/view.ts` `avatarUrlFor` | Nothing to remove. |
| P89 | code | `services/share/src/room-state.ts` `endRoom` | Deletes the room. |
| P90 | code | `services/account/src/billing/creem.ts` (`checkoutStatus` asks Creem about a checkout by the id Creem gave it), `docs/ACCOUNT-SERVICE.md` `For billing it stores only Creem ids`, `services/account/src/billing/actions.ts` `overdeck_user_id` | Ask Creem. |
| P91 | code | `services/account/migrations/0004_billing.sql` `subscriptions`, `checkouts`, `billing_events`, `billing_unresolved`; `services/account/migrations/0017_billing_end_and_health.sql` adds two dates, `ended_at` and `paid_unseen_at` | `services/account/src/deletion.ts` `holderFor` cancels at Creem and deletes subscriptions and checkouts. |
| P92 | code | `services/account/src/billing/access.ts`, `services/account/src/billing/cancel.ts` `cancelForUser` | Nothing to remove. |
| P93 | code | overdeck-landing:src/home/partials/head.html, overdeck-landing:site/js/lib/chrome.js | Clear the site data in your browser. |
| P94 | code | overdeck-landing:site/blog | Clear the cookies in your browser. |
| P95 | code | `services/account/src/account-page/session.ts` `ACCOUNT_SESSION_TTL_MS`, `services/share/src/web-auth.ts` `SESSION_MAX_AGE_S`, `services/account/migrations/0002_account_page.sql` `user_sessions`, `services/share/src/web-auth.ts` `ENV_MAX_AGE_S` | Sign out, or clear the cookies. |
| P96 | code | `docs/TELEMETRY.md`, `src/lib/telemetry/config.ts` `resolveTelemetryState` | Turn it off; events already sent stay at PostHog. |
| P97 | code | `docs/TELEMETRY.md`, `packages/contracts/src/telemetry.ts` | Never sent. |
| P98 | code | `apps/mobile/src/shell/telemetry.ts` `readCachedConfig`, `docs/TELEMETRY.md` | Turn it off on the machine. |
| P99 | code | `docs/TELEMETRY.md` `Operator grouping (opt-in)`, `src/lib/telemetry/operator-hash.ts` | Turn it off. |
| P100 | code | `configuration/telemetry.mdx`, `docs/TELEMETRY.md` `Disable telemetry` | Nothing to remove. |
| P101 | code | No PostHog client in `services/account/package.json`, `services/connect/package.json`, `services/share/package.json` and `services/mcp-relay/package.json` | Nothing to remove. |
| P102 | code | `services/account/wrangler.jsonc`, `services/connect/wrangler.jsonc`, `services/share/wrangler.jsonc` | Nothing to remove. |
| P103 | code | `services/mcp-relay/fly.toml` | Nothing to remove. |
| P104 | code | overdeck-landing:vercel.json | Nothing to remove. |
| P105 | code | `services/account/src/github.ts` | Nothing to remove. |
| P106 | code | `services/connect/src/push/apns.ts`, `services/connect/src/push/fcm.ts` | Nothing to remove. |
| P107 | code | `services/account/src/billing/creem.ts` | Nothing to remove. |
| P108 | code | `docs/TELEMETRY.md` | Nothing to remove. |
| P109 | code | `services/connect/src/integrations/linear-api.ts`, `services/connect/src/integrations/slack-api.ts`, `services/connect/src/integrations/google-chat-rest.ts`, `services/connect/src/integrations/jira-api.ts`, `src/dashboard/server/services/linear-mirror-service.ts`, `src/dashboard/server/services/chat-thread-relay.ts`, `src/dashboard/server/services/jira-mirror-service.ts` | Nothing to remove. |
| P142 | code | `src/dashboard/server/services/rally-client.ts` `addComment`, `src/lib/forge.ts` `createReviewArtifact` | Delete it there. |
| P110 | code | `services/mcp-relay/src/gateway/mcp-forward.ts`; an outside agent that may ask a bot: `src/lib/fleet/serve-publish.ts` `publishServe`, `src/lib/fleet/serve-receive.ts` `receiveServe`; what your agents send it: `src/lib/fleet/client-send.ts` `sendClient`; these words approved by the operator on 2027-01-01 (PAN-8352, answer `q-04f2ed7b`) | Nothing to remove. |
| P111 | code | `docs/MCP-RELAY.md` `client IP`, `services/account/src/rate-limit.ts` `CF-Connecting-IP` | Nothing to remove. |
| P112 | code | `services/account/src/admin/screen.ts`, `services/connect/src/seal.ts` `sealTo` | Nothing to remove. |
| P113 | operator | Promise. | Nothing to remove. |
| P114 | operator | Promise. Slack asks for it: https://docs.slack.dev/developer-policy; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Nothing to remove. |
| P115 | code | `services/account/src/deletion.ts` `requestDeletion`, `runDeletionJob`, `services/account/src/grants.ts` `addGrant` | Deleted by the deletion job. |
| P116 | code | `services/account/src/maintenance.ts` `RETENTION.revokedDevicesMs` | Hourly cleanup. |
| P117 | code | `services/account/src/maintenance.ts` `RETENTION.pendingAttemptsMs` | Hourly cleanup. |
| P118 | code | `services/account/migrations/0007_open_signup.sql` `blocked_accounts`, `services/account/src/grants.ts`, `blockAccount` | Only the operator lifts a block; an account deletion keeps it. |
| P119 | code | `services/account/src/device-flow.ts` `DEVICE_GRANT_TTL_MS`, `services/account/src/maintenance.ts` `RETENTION.deviceGrantsAfterExpiryMs` | Hourly cleanup. |
| P120 | code | `services/account/src/pkce.ts` `AUTH_CODE_TTL_MS`, `services/account/src/sign-in.ts` `AUTH_REQUEST_TTL_MS`, `services/account/src/connect-install.ts` `CONNECT_CODE_TTL_MS`, `services/account/src/account-page/session.ts` `ACCOUNT_SESSION_TTL_MS`, `services/account/src/maintenance.ts` `runMaintenance` | Hourly cleanup. |
| P121 | code | `services/account/src/rate-limit.ts` `LIMITS`, `services/account/src/maintenance.ts` `purgeRateLimits` | Hourly cleanup. |
| P122 | code | `services/account/src/maintenance.ts` `RETENTION.checkoutsAfterExpiryMs`, `RETENTION.billingEventsMs`, `RETENTION.billingUnresolvedMs`, `services/account/src/deletion.ts` `holderFor` | Hourly cleanup and account deletion. |
| P123 | code | `services/account/src/factory-teams.ts` `removeAccountFromOrgs`, `dissolved_at`, `services/account/src/forget-accounts.ts` `forgetDeletedAccounts` | Deleted with the last account. |
| P124 | code | The rows of those sections. | See there. |
| P125 | provider | https://developers.cloudflare.com/d1/reference/time-travel/, https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ (PITR API) | Ends by itself. |
| P126 | code | `services/account/src/deletion.ts` `requestDeletion`, `runDeletionJob`, `services/connect/src/directory.ts` `deleteAccount`, `services/connect/src/account-view.ts` `ACCOUNT_TABLES` | As the text says. |
| P127 | code | `services/account/src/deletion.ts` `runDeletionJob`, `services/account/src/maintenance.ts` `runMaintenance`, `services/account/src/deletion.ts` `DELETION_OVERDUE_MS`, `scripts/ci/account-deletion-watch.mjs`, `services/connect/src/integrations/account-store.ts` `uninstallAllIntegrations`, `services/connect/src/directory.ts` `deleteAccount`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Hourly retry. |
| P128 | code | `services/account/src/maintenance.ts` `RETENTION.completedDeletionJobsMs`, `services/account/migrations/0001_init.sql` `deletion_jobs`, `services/account/src/mcp-hostnames.ts` `releaseHostnamesForUser`, `services/account/src/factory-teams.ts` `removeAccountFromOrgs`, `services/account/src/forget-accounts.ts` `forgetDeletedAccounts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | As the text says. |
| P129 | code | `services/connect/src/integrations/account-store.ts` `forgetIntegrationMachine`, `uninstallAs` | Deletes the connection. |
| P130 | code | `services/connect/src/integrations/account-store.ts` `forgetIntegrationMachine`, `integrationAlarm`, `INTEGRATION_REMOVAL_RETRY_MS`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | The record stays until a retry works; the operator deletes it on request. |
| P131 | code | `services/connect/src/integrations/install-base.ts` `allowlist`, `services/connect/src/integrations/google-chat-install.ts` `chat_people` | Deletes your id and name from the allowlist; for Google Chat see P156. |
| P132 | operator | Promise. | Nothing to remove. |
| P133 | operator | Promise. | Nothing to remove. |
| P134 | operator | Promise. Slack asks for it: https://docs.slack.dev/developer-policy | Nothing to remove. |
| P135 | operator | Promise; the versions are in this repository. | Nothing to remove. |
| P136 | code | `services/account/src/routes.ts` `unhandled error` | Not removed one by one. |
| P137 | code | `services/mcp-relay/src/gateway/limits.ts`, `services/mcp-relay/src/gateway/server.ts` `client.ip` | Gone at the latest when the relay restarts. |
| P138 | code | `configuration/github-app.mdx` `What smee.io can see` | Nothing to remove. |
| P139 | code | overdeck-landing:site/blog | Nothing to remove. |
| P140 | code | `src/lib/mcp/relay/acme.ts` `LETS_ENCRYPT_DIRECTORY`, `GOOGLE_TRUST_SERVICES_DIRECTORY`, `services/account/src/mcp-hostnames.ts` `labelFromBytes` | Public certificate logs cannot be changed. |
| P141 | code | `services/links/web/main.ts` `localStorage`, `services/links/web/open-flow.ts` | Clear the site data in your browser. |
| P143 | code | `services/connect/src/integrations/install-base.ts` `install`, `allowlist`, `packages/contracts/src/connect.ts` `INTEGRATION_ALLOWLIST_MAX`, `services/connect/src/integrations/google-chat-install.ts` `install`, `services/connect/src/integrations/account-store.ts` `integration_installs` | `services/connect/src/integrations/google-chat-install.ts` `uninstall`, `wipe` and `services/connect/src/integrations/account-store.ts` `removeInstall` delete all of it. |
| P144 | code | `services/connect/src/integrations/google-chat-install.ts` `noteSpace`, `chat_spaces`, `chat_people` | Deleted with the connection. |
| P145 | code | `services/connect/src/integrations/google-chat-install.ts` `writeRoute`, `chat_routes`, `GoogleChatRouteHost`, `chat_route` | `services/connect/src/integrations/google-chat-install.ts` `clearRoutes`; what is left over: see P159. |
| P146 | code | `services/connect/src/integrations/google-chat-api.ts` `readGooglePerson`, `services/connect/src/integrations/google-chat-install.ts` `install` (the token columns stay empty), `services/connect/src/integrations/google-chat-rest.ts` `GoogleTokenCache` | Nothing stored. |
| P147 | code | `services/connect/src/integrations/account-store.ts` `integration_events`, `intake`, `packages/contracts/src/google-chat.ts` `googleChatForwardBody` (the quoted text and its writer), `googleChatThreadKey`, `services/connect/src/integrations/google-chat-files.ts` `sealFiles` (a ticket in the place of Google's name for a file) | Deleted when the machine confirms them, or after the hold time. |
| P148 | code | `services/connect/src/integrations/install-base.ts` `seen_deliveries`, `recordSeen`, `services/connect/src/integrations/install-expiry.ts` `expireRows`, `packages/contracts/src/google-chat.ts` `eventId` | Deleted by the alarm after 24 hours, or with the connection. |
| P149 | code | `services/connect/src/integrations/google-chat-routes.ts` `googleChatEvents`, `spaceChanged`, `packages/contracts/src/google-chat.ts` `googleChatForwardBody` (it copies neither the email address nor the picture), `quoteOf` (nothing of a quote from another space), `packages/contracts/src/chat-quotes.ts` `chatQuote` | The email address and the picture are never stored. |
| P150 | code | `services/connect/src/integrations/google-chat-rest.ts` `listPeople`, `services/connect/src/integrations/google-chat-install.ts` `answerCall` | Never stored. |
| P151 | code | `services/connect/src/integrations/google-chat-routes.ts` `deliver`, `services/connect/src/integrations/google-chat-install.ts` `event`, `answerCall`, `allowed` | Nothing to remove. |
| P152 | operator | Promise; approved by the operator on 2026-12-28 together with every other new and changed Google Chat block (PAN-7720, answer `od-68005cd0`). Google asks for it: https://developers.google.com/workspace/workspace-api-user-data-developer-policy, "Limited use of user data" | Nothing to remove. |
| P153 | code | `services/connect/src/integrations/account-store.ts` `intake`, `services/connect/src/seal.ts` `sealTo` | Nothing to remove. |
| P154 | code | `services/connect/src/integrations/google-chat-install.ts` `chat`, `answerCall`, `services/connect/src/integrations/google-chat-rest.ts` `postMessage`, `updateMessage`, `services/connect/src/log.ts` `logFrame`, `src/dashboard/server/services/chat-asks.ts` `finishEdit`; wording approved by the operator on 2026-12-29 (PAN-7905, answer `od-aadde11d`); the exception for files approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`) | Never stored, except the files of P168. |
| P155 | code | `packages/contracts/src/connect.ts` `INTEGRATION_HOLD_MS`, `services/connect/src/integrations/account-store.ts` `expire`, `integrationAlarm` | An alarm deletes waiting messages. |
| P156 | code | `services/connect/src/integrations/google-chat-install.ts` `event` (it refuses a person before `seenBefore`), `wipe`, `routeGone`, `refused`, `services/connect/src/integrations/install-base.ts` `seenBefore`, `allowlist`, `services/connect/src/integrations/install-expiry.ts` `expireRows`, `services/connect/src/integrations/account-store.ts` `INTEGRATION_STATE_TTL_MS`, `integration_states`, `purgeStates`, `services/connect/src/integrations/account-store.ts` `integrationAlarm` | Ids: deleted by the alarm after 24 hours, or with the connection. Unfinished sign-in: deleted by the alarm after 15 minutes. The rest: as the text says. |
| P157 | code | `services/connect/src/integrations/account-store.ts` `integration-list`, `listInstalls` (every machine of the account), `integrationEvent` and `integration-chat` (the target machine only) | Nothing to remove. |
| P158 | code | `services/connect/src/integrations/google-chat-install.ts` `uninstall`, `wipe`, `services/connect/src/integrations/account-store.ts` `removeInstall`, `docs/CONNECT-SERVICE.md` `Google Chat (PAN-7672)`; the files: `services/connect/src/integrations/google-chat-install.ts` `clearLinks`; the words about files approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`) | Deletes the connection, its allowlist, spaces, people, handled ids, waiting messages and shared files; for the exceptions see P159 and P170. |
| P159 | code | `services/connect/src/integrations/google-chat-install.ts` `clearRoutes`, `tellRoute`, `services/connect/src/integrations/google-chat-routes.ts` `deliver`, `spaceChanged`; wording approved by the operator on 2026-12-28 (PAN-7794, answer `od-28ffb085`) | As the text says. |
| P160 | code | `services/connect/src/integrations/google-chat-routes.ts` `googleChatEvents`, `services/connect/src/integrations/google-chat-install.ts` `answerCall`, `services/connect/wrangler.jsonc` `INTEGRATION_LIMIT` | Ends by itself. |
| P161 | code | `services/connect/src/integrations/google-chat-routes.ts` `GOOGLE_CHAT_TEXT`, `answerOf`, `src/dashboard/server/services/chat-thread-relay.ts`, `src/dashboard/server/services/google-chat-relay.ts`, `src/dashboard/server/services/google-chat-asks.ts`, `src/dashboard/server/services/chat-ask-watch.ts` `create`, `src/dashboard/server/services/chat-delegation.ts` `projectButtons`, `src/dashboard/server/services/factory-google-chat.ts` `googleChatPort`, `src/dashboard/server/services/chat-asks.ts` `finishEdit`; wording approved by the operator on 2026-12-29 (PAN-7905, answer `od-aadde11d`); messages that a conversation prepares (PAN-8348): `src/dashboard/server/services/chat-prepared-messages.ts` `PreparedMessages`, `src/dashboard/server/services/approval-kept-answers.ts` `keepPrepared`; the words about them approved by the operator on 2026-12-31 (PAN-8352, answer `q-754aa366`); the text of files sent with an answer: `src/dashboard/server/services/google-chat-file-text.ts` `googleChatFileText`; the words about it approved by the operator on 2027-01-01 (PAN-8352, answer `q-04f2ed7b`); the card of a file: `services/connect/src/integrations/google-chat-rest.ts` `contentOf`; the words about files approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`); files and messages that go out after a countdown (PAN-8410): `src/dashboard/server/services/approval-outgoing.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`); reactions (PAN-8485, words not approved yet): `src/dashboard/server/services/google-chat-relay.ts` `googleChatReactionPort`, `services/connect/src/integrations/google-chat-rest.ts` `addReaction`, which Google refuses today; questions of a connected conversation and the setting (PAN-8481, words not approved yet): `src/dashboard/server/services/chat-ties.ts` `tiedWork`, `src/dashboard/server/services/chat-ask-watch.ts` `tellThread`, `src/lib/integrations/outgoing-settings.ts` `showsQuestionsInSharedPlaces` | Delete the messages in Google Chat. |
| P162 | code | `src/dashboard/server/services/chat-request.ts` `envelopes`, `quoteParts` (the quoted text and its writer), `src/dashboard/server/services/chat-file-delivery.ts`, `src/dashboard/server/services/approval-gate.ts` `approve` (`withFiles`), `src/dashboard/server/services/factory-google-chat.ts` `earlierMessages` (no thread), `src/dashboard/server/services/chat-asks.ts` `deliverAnswer` | Ask the provider; Overdeck has no copy on overdeck.ai. |
| P163 | provider | https://developers.cloudflare.com/workers/observability/logs/workers-logs/, `services/account/wrangler.jsonc` | Ends by itself. |
| P164 | code | `src/dashboard/server/services/chat-files.ts` `forget`, `sweep`, `CHAT_FILES_KEPT_MS`, `src/dashboard/server/services/chat-file-delivery.ts` `toConversation`, `toAgent`, `SENT_FILES_KEPT_MS`, `src/dashboard/server/services/approval-gate.ts` `decline`; the files of an answer: `src/dashboard/server/services/chat-answer-files.ts` `attach`, `src/dashboard/server/services/approval-kept-answers.ts` `keepAnswer`; their wording approved by the operator on 2026-12-31 (PAN-8250, answer `q-3bed0e04`); messages that a conversation prepares (PAN-8348): `src/dashboard/server/services/chat-prepared-messages.ts` `PreparedMessages`, `src/dashboard/server/services/approval-kept-answers.ts` `keepPrepared`; the words about them approved by the operator on 2026-12-31 (PAN-8352, answer `q-754aa366`); the files of the chat apps: `src/dashboard/server/services/managed-bots/messengers-door.ts` `forgetMessengerAccount`; a countdown: `src/dashboard/server/services/approval-outgoing.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | On your computer: decline the message or the answer, or delete the conversation. |
| P165 | code | `services/connect/src/integrations/slack-api.ts` `SLACK_BOT_SCOPES`, `src/dashboard/server/services/slack-web-api.ts` `file`, `loadSlackFile`, `packages/contracts/src/chat-files.ts` `slackFileFacts`, `src/dashboard/server/services/approval-gate.ts` `approve` (`withFiles`); the files of an answer: `src/dashboard/server/services/slack-web-api.ts` `postFiles`; their wording approved by the operator on 2026-12-31 (PAN-8250, answer `q-3bed0e04`); messages that a conversation prepares (PAN-8348): `src/dashboard/server/services/chat-prepared-messages.ts` `PreparedMessages`, `src/dashboard/server/services/approval-kept-answers.ts` `keepPrepared`; the words about them approved by the operator on 2026-12-31 (PAN-8352, answer `q-754aa366`); who is in the channel before a countdown (PAN-8410): `src/dashboard/server/services/approval-place-people.ts`, `src/dashboard/server/services/approval-last-look.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Uninstall the connection, which removes the bot and its rights. On your computer: see P164. |
| P166 | code | `services/connect/src/integrations/google-chat-install.ts` `answerCall` (`file`), `services/connect/src/integrations/google-chat-rest.ts` `downloadPiece`, `packages/contracts/src/google-chat.ts` `filesOf` (a file of Google Drive gets no ref), `services/connect/src/log.ts` `logFrame` | Never stored on overdeck.ai. |
| P167 | code | `src/dashboard/server/services/approval-gate.ts` `admit`, `EXPIRES_AFTER_MS`, `KEPT_AFTER_END_MS`, `src/dashboard/server/services/approval-kept-answers.ts` `holdAnswer`, `keepAnswer`, table `foreign_messages` in `src/lib/overdeck/foreign-message-records.ts`; the quoted message and its writer: `src/dashboard/server/services/chat-request.ts` `waitingQuote`; a stop does not wait: `src/dashboard/server/services/factory-google-chat.ts` `written`; a comment that waits or was declined stays out of prompts: `src/lib/tracker/foreign-comments.ts` `commentsForPrompt`, `holdBack`, table `foreign_message_comments` in `src/lib/overdeck/foreign-message-records.ts`; words that a model can see earlier: `src/lib/cloister/work-agent-prompt.ts` `getTrackerContext`, `src/dashboard/server/services/factory-slack.ts` `earlierMessages`, `src/dashboard/server/services/factory-google-chat.ts` `quoteOf`; the words of this block approved by the operator on 2026-12-29 (PAN-7939); requests that go on by themselves (PAN-8246): `src/dashboard/server/services/approval-countdown.ts` `makeApprovalCountdown`, `switchOn` and `changePeople` in `src/dashboard/server/services/approval-gate.ts`, `AUTOMATIC_SECONDS` in `packages/contracts/src/to-approve.ts`, table `foreign_message_people` in `src/lib/overdeck/foreign-message-records.ts`; that sentence approved by the operator on 2026-12-31 (question q-6e93042a, PAN-8254); messages that a conversation prepares (PAN-8348): `src/dashboard/server/services/chat-prepared-messages.ts` `PreparedMessages`, `src/dashboard/server/services/approval-kept-answers.ts` `keepPrepared`, and the earlier messages that a tie remembers: `src/dashboard/server/services/chat-ties.ts` `ChatTie.recent`, `EARLIER_MAX`; the words about them approved by the operator on 2026-12-31 (PAN-8352, answer `q-754aa366`); the chat apps: `src/dashboard/server/services/managed-bots/messengers-door.ts`; countdowns for a place (PAN-8410): `src/dashboard/server/services/approval-outgoing.ts`, `src/dashboard/server/services/approval-place-people.ts`, forgotten when the conversation is disconnected: `src/dashboard/server/services/chat-tie-runner.ts` `disconnected`, `src/dashboard/server/services/approval-gate.ts` `forgetPlace`; who may ask for work in a connected place (PAN-8477), kept on this computer: `src/dashboard/server/services/approval-work.ts` `makeWorkGrants`, table `foreign_message_askers` in `src/lib/overdeck/foreign-message-records.ts`; rules and webhook triggers: `src/dashboard/server/services/managed-bots/automation-events.ts` `receive`, `src/lib/triggers/deliver.ts` `deliverTriggerEvent`; tools of a bot: `src/dashboard/server/services/managed-bots/memory-abilities.ts`; the words of this release approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Not on overdeck.ai, so nothing to remove. |
| P168 | code | `services/connect/src/integrations/google-chat-shared-file.ts` `GoogleChatSharedFileHost`, `SHARED_FILE_SCHEMA` (the key is never stored), `sharedFileUrl`, `services/connect/src/integrations/google-chat-install.ts` `upload`, `services/connect/src/integrations/google-chat-files.ts` `sealTicket`; the words approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`) | Press Disconnect, or wait 7 days; see P170. |
| P169 | code | `services/connect/src/integrations/google-chat-shared-file-routes.ts` `sharedFilePage`, `sharedFileDownload` (no sign-in, no log line), `services/connect/wrangler.jsonc` (no `observability`); the words approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`) | Nothing to remove. |
| P170 | code | `services/connect/src/integrations/google-chat-shared-file.ts` `SHARED_FILE_KEPT_MS`, `endSharedFile`, started by `services/connect/src/index.ts` `alarm`; `services/connect/src/integrations/google-chat-install.ts` `clearLinks`, `deleteLink`; the words approved by the operator on 2026-12-31 (PAN-8329, answer `od-d03e0447`) | As the text says. |
| P171 | code | `src/dashboard/server/services/managed-bots/messengers-door.ts`, `src/dashboard/server/services/managed-bots/messengers-setup.ts`, `src/dashboard/server/services/managed-bots/localchat-messages.ts`; the notification on the phone: `src/dashboard/server/services/needs-you-push-service.ts`, `src/lib/push/native-provider.ts` `createNativePushProvider`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Nothing to remove. |
| P172 | code | `src/dashboard/server/services/managed-bots/messengers-telegram-api.ts` `readTelegramUpdate`, `src/dashboard/server/services/managed-bots/messengers-discord-gateway.ts` `INTENTS`, `src/dashboard/server/services/managed-bots/messengers-discord.ts`, `src/dashboard/server/services/managed-bots/messengers-discord-api.ts`, `src/dashboard/server/services/managed-bots/localchat-lark.ts`, `src/dashboard/server/services/managed-bots/localchat-messages.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P175. |
| P173 | code | `src/dashboard/server/services/managed-bots/localchat-messages-db.ts` `HEAD`, `src/dashboard/server/services/managed-bots/localchat-messages.ts` `stage` `sweepStaged`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P175. |
| P174 | code | `src/dashboard/server/services/approval-gate.ts` `WRITER_TEXT`, `src/dashboard/server/services/managed-bots/routes-reply.ts` `DECIDED`, `src/dashboard/server/services/managed-bots/messengers-setup.ts` `TEST_TEXT`, `src/dashboard/server/services/managed-bots/messengers-door.ts`, `src/dashboard/server/services/approved-writer.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`); reactions (PAN-8485, words not approved yet): `src/dashboard/server/services/managed-bots/messengers-door.ts` `register` | See P175. |
| P175 | code | `src/dashboard/server/services/managed-bots/messengers-setup.ts` `disconnect`, `src/dashboard/server/services/approval-gate.ts` `forgetAccount` `KEPT_AFTER_END_MS`, `src/lib/overdeck/foreign-message-records.ts` `purgeForeignMessage`; the names that stay: `src/lib/overdeck/managed-bot-route-records.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | As the text says. |
| P176 | code | `src/dashboard/server/services/managed-bots/apps-google.ts`, `src/dashboard/server/services/managed-bots/apps-composio.ts`, `src/lib/mcp/host-servers.ts`; the sign-in comes back to the computer itself: `src/dashboard/server/services/managed-bots/apps-google-signin.ts`; events arrive at its own public address: `src/lib/triggers/setup.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Nothing to remove. |
| P177 | code | `src/dashboard/server/services/managed-bots/apps-google.ts`, `src/dashboard/server/services/managed-bots/apps-google-mail.ts`, `src/dashboard/server/services/managed-bots/apps-google-files.ts`; a tool that changes something asks: `src/dashboard/server/services/managed-bots/memory-abilities.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P181. |
| P178 | code | `src/dashboard/server/services/managed-bots/apps-composio.ts` `addTrigger`, `src/dashboard/server/services/managed-bots/apps-grants.ts` `composioEvents`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P181. |
| P179 | code | `src/lib/mcp/host-servers.ts`, `src/lib/mcp/remote-tools.ts` `listRemoteTools`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P181. |
| P180 | code | `src/dashboard/server/services/managed-bots/apps-grants.ts`, `src/dashboard/server/services/managed-bots/automation-events.ts` `receive`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P181. |
| P181 | code | `src/dashboard/server/services/managed-bots/apps-grants.ts` `disconnect` `composioEvents`, `src/dashboard/server/services/managed-bots/apps-providers.ts` `forget`, `src/dashboard/server/services/managed-bots/apps-composio.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | As the text says. |
| P182 | code | `src/dashboard/server/services/managed-bots/rooms-posts.ts`, `src/dashboard/server/services/managed-bots/rooms-handoff.ts`, `src/lib/anywhere/link-client.ts` `linkFetch`, `configuration/shared-sessions.mdx`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | Nothing to remove. |
| P183 | code | `src/dashboard/server/services/managed-bots/rooms-posts.ts` `accessAt`, `src/dashboard/server/services/managed-bots/rooms-handoff.ts`, `src/dashboard/server/services/managed-bots/rooms-membership.ts`, `src/dashboard/server/services/managed-bots/memory-storage.ts` `mayRead`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P185. |
| P184 | code | `src/dashboard/server/services/managed-bots/authority-effects.ts` `FOR_OUTSIDE`, `packages/contracts/src/managed-bot-rooms.ts` `MANAGED_BOT_ROLE_GRANTS`, `src/dashboard/server/services/managed-bots/messengers-door.ts`, `src/dashboard/server/services/managed-bots/routes-tracker.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See P185. |
| P185 | code | `src/dashboard/server/services/managed-bots/rooms-delete.ts` `deletingManagedBotRooms`, `src/lib/overdeck/managed-bot-delete-records.ts` `deleteManagedBotRoomPost`, `deleteManagedBotRoom`, `src/dashboard/server/services/managed-bots/rooms-posts.ts` `mayDelete`, `accessAt`, `src/dashboard/server/services/managed-bots/rooms-unlink.ts` `endManagedBotSharingWith`, `src/dashboard/frontend/src/components/Settings/anywhere/MachinesPanel.tsx` `handleUnlink`; the words approved by the operator on 2027-01-01 (PAN-8422, answer `od-3b7c8502`) | As the text says. |
| P186 | code | `src/dashboard/server/services/managed-bots/messengers-telegram-api.ts`, `src/dashboard/server/services/managed-bots/messengers-discord-api.ts`, `src/dashboard/server/services/managed-bots/localchat-lark-api.ts`, `src/dashboard/server/services/managed-bots/localchat-messages.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See the section. |
| P187 | code | `src/dashboard/server/services/managed-bots/apps-google.ts`, `src/dashboard/server/services/managed-bots/apps-composio.ts`, `src/lib/mcp/remote-tools.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See the section. |
| P188 | code | `src/dashboard/server/services/managed-bots/rooms-posts.ts`, `src/dashboard/server/services/managed-bots/rooms-handoff.ts`; the words approved by the operator on 2027-01-01 (PAN-8402, answer `od-df1e02d4`) | See the section. |

## Terms of service

| Id | Kind | Where it is proved | What a removal does |
| --- | --- | --- | --- |
| T1 | operator | The day of publication; approved by the operator on 2026-12-27. | Nothing to remove. |
| T2 | operator | Named by the operator on 2026-12-27; the services are in `docs/ACCOUNT-SERVICE.md`, `docs/CONNECT-SERVICE.md`, `docs/MCP-RELAY.md` and `docs/SHARED-SESSIONS.md`. | Nothing to remove. |
| T3 | code | `LICENSE`, `configuration/remote-access.mdx` | Nothing to remove. |
| T4 | code | `services/LICENSE.md` | Nothing to remove. |
| T5 | operator | Term. | Nothing to remove. |
| T6 | operator | Sign-in: `services/account/src/github.ts`. The age is a term. | Nothing to remove. |
| T7 | code | `services/account/src/account-page/actions.ts` `revokeDevice` | Nothing to remove. |
| T8 | operator | Term. | Nothing to remove. |
| T9 | operator | Term. | Nothing to remove. |
| T10 | operator | Term. | Nothing to remove. |
| T11 | operator | Term. | Nothing to remove. |
| T12 | operator | Term. | Nothing to remove. |
| T13 | code | `services/connect/src/integrations/install-base.ts` `allowed` | Nothing to remove. |
| T14 | operator | Term; the use is described in `docs/legal/privacy.md`. | Nothing to remove. |
| T15 | code | `docs/legal/privacy.md` | Nothing to remove. |
| T16 | operator | Term. | Nothing to remove. |
| T17 | code | `services/account/src/billing/creem.ts` | Nothing to remove. |
| T18 | code | `services/account/src/billing/page-sections.ts` `MANAGE_BILLING_BUTTON` | Nothing to remove. |
| T19 | code | `services/account/src/billing/cancel.ts` `cancelForUser` | Nothing to remove. |
| T20 | operator | Term. | Nothing to remove. |
| T21 | operator | Term. | Nothing to remove. |
| T22 | operator | Term. | Nothing to remove. |
| T23 | code | `services/account/src/account-page/actions.ts`, `services/account/src/deletion.ts` `requestDeletion` | See the privacy page. |
| T24 | operator | Blocking: `services/account/src/grants.ts`. The rest is a term. | Nothing to remove. |
| T25 | operator | Promise; the versions are in this repository. | Nothing to remove. |
| T26 | operator | Named by the operator on 2026-12-27; mail tested in both directions on 2026-12-28. | Nothing to remove. |

## Stored tables

Every table of the hosted services and the blocks that describe it. A new table needs a row here.

| Table | Where | Blocks |
| --- | --- | --- |
| `users` | D1, `services/account/migrations/` | P10 |
| `grants` | D1, `services/account/migrations/` | P13 |
| `pending_attempts` | D1, `services/account/migrations/` | P14, P117 |
| `devices` | D1, `services/account/migrations/` | P11, P116 |
| `auth_requests` | D1, `services/account/migrations/` | P12, P120 |
| `auth_codes` | D1, `services/account/migrations/` | P120 |
| `device_grants` | D1, `services/account/migrations/` | P12, P119 |
| `sign_in_confirmations` | D1, `services/account/migrations/` | P12, P120 |
| `user_sessions` | D1, `services/account/migrations/` | P95, P120 |
| `admin_sessions` | D1, `services/account/migrations/` | No personal data of a user: the sign-in of the operator to the admin page. |
| `connect_codes` | D1, `services/account/migrations/` | P120 |
| `gateway_codes` | D1, `services/account/migrations/` | P75 |
| `rate_limits` | D1, `services/account/migrations/` | P16, P121 |
| `subscriptions` | D1, `services/account/migrations/` | P91, P122 |
| `checkouts` | D1, `services/account/migrations/` | P91, P122 |
| `billing_events` | D1, `services/account/migrations/` | P91, P122 |
| `billing_unresolved` | D1, `services/account/migrations/` | P91, P122 |
| `blocked_accounts` | D1, `services/account/migrations/` | P118 |
| `deletion_jobs` | D1, `services/account/migrations/` | P128 |
| `mcp_hostnames` | D1, `services/account/migrations/` | P77, P128 |
| `orgs` | D1, `services/account/migrations/` | P15, P123 |
| `org_members` | D1, `services/account/migrations/` | P15, P123 |
| `org_projects` | D1, `services/account/migrations/` | P15, P123 |
| `org_access` | D1, `services/account/migrations/` | P15, P123 |
| `org_invitations` | D1, `services/account/migrations/` | P15, P123 |
| `org_events` | D1, `services/account/migrations/` | P15, P123 |
| `machines` | Account Durable Object, `services/connect/src/directory-store.ts` | P21 |
| `clients` | Account Durable Object, `services/connect/src/directory-store.ts` | P22 |
| `client_activities` | Account Durable Object, `services/connect/src/directory-store.ts` | P22 |
| `activity_reports` | Account Durable Object, `services/connect/src/directory-store.ts` | P22 |
| `approvals` | Account Durable Object, `services/connect/src/directory-store.ts` | P33 |
| `relay_usage` | Account Durable Object, `services/connect/src/directory-store.ts` | P23 |
| `turn_mints` | Account Durable Object, `services/connect/src/directory-store.ts` | P23 |
| `held_prefs` | Account Durable Object, `services/connect/src/directory-store.ts` | P24 |
| `meta` | Account Durable Object, `services/connect/src/directory-store.ts` | No personal data: counters and time windows. |
| `inboxes` | Account Durable Object, `services/connect/src/inbox.ts` | P72 |
| `inbox_events` | Account Durable Object, `services/connect/src/inbox.ts` | P25, P32 |
| `integration_installs` | Account Durable Object, `services/connect/src/integrations/account-store.ts` | P36, P48, P62, P143 |
| `integration_removals` | Account Durable Object, `services/connect/src/integrations/account-store.ts` | P130 |
| `integration_states` | Account Durable Object, `services/connect/src/integrations/account-store.ts` | P44, P156 |
| `integration_state_owners` | Account Durable Object, `services/connect/src/integrations/account-store.ts` | P44, P156 |
| `integration_events` | Account Durable Object, `services/connect/src/integrations/account-store.ts` | P38, P50, P147 |
| `install` | Install Durable Object, `services/connect/src/integrations/install-base.ts` | P36, P48, P62, P143 |
| `allowlist` | Install Durable Object, `services/connect/src/integrations/install-base.ts` | P36, P48, P143 |
| `seen_deliveries` | Install Durable Object, `services/connect/src/integrations/install-base.ts` | P39, P51, P148, P156 |
| `slack_threads` | Install Durable Object, `services/connect/src/integrations/slack-install.ts` | P51, P57 |
| `jira_meta` | Install Durable Object, `services/connect/src/integrations/jira-install.ts` | P62 |
| `chat_routes` | Install Durable Object, `services/connect/src/integrations/google-chat-install.ts` | P145 |
| `chat_route` | Install Durable Object, `services/connect/src/integrations/google-chat-install.ts` | P145, P159 |
| `chat_spaces` | Install Durable Object, `services/connect/src/integrations/google-chat-install.ts` | P144, P156 |
| `chat_people` | Install Durable Object, `services/connect/src/integrations/google-chat-install.ts` | P144, P156 |
| `chat_links` | Install Durable Object, `services/connect/src/integrations/google-chat-install.ts` | P158, P170 |
| `shared_file` | Install Durable Object, `services/connect/src/integrations/google-chat-shared-file.ts` | P168, P170 |
| `shared_file_pieces` | Install Durable Object, `services/connect/src/integrations/google-chat-shared-file.ts` | P168, P170 |
| `room` | Room Durable Object, key `room` in `services/share/src/room.ts` (not an SQL table) | P84 |
| `vault_meta` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |
| `vault_refs` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |
| `vault_ref_parts` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |
| `vault_slots` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |
| `vault_objects` | Vault Durable Object, `services/vault/src/schema.ts`; the bodies in the R2 bucket `overdeck-vault` | None yet: the vault is not open. The words are in #8162. |
| `vault_uploads` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |
| `vault_machines` | Vault Durable Object, `services/vault/src/schema.ts` | None yet: the vault is not open. The words are in #8162. |

## What changed since 0.104.1

Each change of `v0.104.1..8aa501a8786`, and whether the page needs words for it (PAN-8402). The later merges on `main` up to 2027-01-01 have rows too.

| Change | New words? | Blocks | Proof |
| --- | --- | --- | --- |
| PAN-8195 Telegram, Discord | yes | P171, P172, P174, P175, P186, P8, P9, P164, P167 | `src/dashboard/server/services/managed-bots/messengers-telegram-api.ts` `readTelegramUpdate`, `src/dashboard/server/services/managed-bots/messengers-discord-gateway.ts` `INTENTS`, `src/dashboard/server/services/managed-bots/messengers-setup.ts` `disconnect` |
| PAN-8196, PAN-8405 Feishu, Lark, Messages | yes | P171, P172, P173, P174, P175, P186, P8, P9, P164, P167 | `src/dashboard/server/services/managed-bots/localchat-lark-api.ts`, `src/dashboard/server/services/managed-bots/localchat-messages.ts`, `src/dashboard/server/services/managed-bots/localchat-messages-db.ts`; the review point (words kept when somebody disconnects during a send) is solved: `src/dashboard/server/services/approval-gate.ts` `forgetAccount`, `src/lib/overdeck/foreign-message-records.ts` `purgeForeignMessage` |
| PAN-8197 Google, Composio, MCP tools | yes | P176, P177, P178, P179, P180, P181, P187, P8, P9 | `src/dashboard/server/services/managed-bots/apps-google.ts`, `src/dashboard/server/services/managed-bots/apps-composio.ts`, `src/lib/mcp/host-servers.ts`; events of Composio arrive at the public address of the computer: `src/dashboard/server/services/managed-bots/apps-grants.ts` `composioEvents` |
| PAN-8198 People and rooms | yes | P182, P183, P184, P185, P188, P8 | `src/dashboard/server/services/managed-bots/rooms-posts.ts`, `src/dashboard/server/services/managed-bots/rooms-handoff.ts`; between computers the channel is encrypted, so the relay reads nothing (P28): `src/lib/anywhere/link-client.ts` `linkFetch` |
| PAN-8192 Rules for bots | yes: a fifth way past To approve | P167 | a rule that the operator switched on gives a bot the words of its event: `src/dashboard/server/services/managed-bots/automation-events.ts` `receive`, `src/dashboard/server/services/managed-bots/automation-github-events.ts`, `src/dashboard/server/routes/webhooks.ts` |
| PAN-8194 Bots in Slack, Google Chat, GitHub, Linear | yes, small: the same receivers, but GitHub and Linear now get the answers of bots with the text of files | P45, P69; P58 and P161 cover the rest | `src/dashboard/server/services/managed-bots/routes-rooms.ts`, `src/dashboard/server/services/managed-bots/routes-reply.ts` |
| PAN-8410 Countdown for messages of Overdeck | yes | P58, P161, P164, P165, P167 | `src/dashboard/server/services/approval-outgoing.ts`, `src/dashboard/server/services/approval-last-look.ts`, `src/dashboard/server/services/approval-place-people.ts` |
| PAN-8329 Files as download links | yes, approved (answer `od-d03e0447`), not online | P154, P158, P161, P168, P169, P170 | `services/connect/src/integrations/google-chat-shared-file.ts` |
| PAN-7695 ([#8324](https://github.com/eltmon/overdeck/pull/8324)) Removal of a connection | yes, approved (answer `od-df1e02d4`), not online | P127, P128, P130 | `services/connect/src/integrations/account-store.ts` `uninstallAllIntegrations` |
| PAN-8352 Words for prepared messages | yes, approved (answers `q-754aa366`, `q-04f2ed7b`), online since 0.104.1 | P58, P161, P164, P165, P167 | `docs/legal/privacy.md` |
| PAN-8193 Suggestions, memory, budgets | no: the provider of P9 | P9 | `src/dashboard/server/services/managed-bots/upkeep-model.ts`, `src/dashboard/server/services/managed-bots/upkeep-tidy.ts` |
| PAN-8199 Ready-made jobs, import | no: reads records and folders of this computer | P7 | `src/dashboard/server/services/managed-bots/library-catalog.ts`, `src/dashboard/server/services/managed-bots/library-import.ts` |
| PAN-8209 Fleet policy, PAN-8214 Playbooks | no: an outside agent gets what your agents send it | P110 | `src/lib/fleet/policy-apply.ts`, `src/lib/fleet/playbooks-run.ts` |
| PAN-8212 Waiting line, PAN-8213 One writer | no: local; PAN-8213 gives agents fewer keys | P7 | `src/lib/fleet/queue-admit.ts`, `src/lib/fleet/owner-restrict.ts` |
| PAN-8315 First screen | no: "I need help" is answered on this computer | P7 | `src/dashboard/frontend/src/components/home/simple/callForHelp.ts` |
| PAN-8321 Google button | no: loads the program of Google from GitHub and sends no data of yours; the sign-in is with the provider of P9 | P9 | `src/lib/managed-tools/pins.ts`, `src/lib/antigravity-auth.ts` |
| PAN-8316 Which account do you have | no: merged on 2027-01-01; the message goes to the provider of the account that you choose, and the new telemetry values are names of routes | P9, P96, P97 | `src/lib/overdeck/start-account.ts`, `src/dashboard/server/routes/start-account.ts`, `packages/contracts/src/telemetry.ts` |
| PAN-7696 Expired rows are deleted by an alarm | yes, not approved, not online: the connect Worker deletes expired ids and unfinished installations at their limit, so three sentences changed | P44, P57, P156 | `services/connect/src/integrations/install-expiry.ts` `expireRows`, `services/connect/src/integrations/install-alarm.ts` `installAlarm`, `services/connect/src/integrations/account-store.ts` |
| PAN-7697 A connection that nobody signs in to again is deleted | yes, not approved, not online: the connect Worker deletes a Linear, Slack or Jira connection 30 days after its token was refused, so four blocks changed | P43, P47, P56, P65 | `services/connect/src/integrations/install-expiry.ts` `RECONNECT_TTL_MS`, `services/connect/src/integrations/install-base.ts` `endUnrenewed`, `services/connect/src/integrations/install-alarm.ts` `installAlarm` |
| PAN-8422 Posts and rooms can be deleted | yes, approved (answer `od-3b7c8502`), not online: Overdeck has a button for it now | P185 | `src/dashboard/server/services/managed-bots/rooms-delete.ts`, `src/lib/overdeck/managed-bot-delete-records.ts` |
| PAN-8485 👀 and 👍 on a message | yes, not approved, not online: Slack, GitHub, Telegram, Discord, Feishu and Lark receive reactions, and Google when it allows them, so four blocks changed. The connect Worker also asks Slack for the right `reactions:write` | P58, P69, P161, P174 | `src/dashboard/server/services/chat-reactions.ts`, `services/connect/src/integrations/slack-api.ts` `SLACK_BOT_SCOPES` |
| PAN-8481 Questions in private | yes, not approved, not online: questions of a connected conversation now go to the owner's private chat in Slack or Google Chat, and a setting shows questions in the place | P58, P161 | `src/dashboard/server/services/chat-ask-watch.ts`, `src/dashboard/server/services/question-places.ts` |
| PAN-7650 Embedding package at first use | no: gets a program package from npm at the first local search of documentation and sends no data of yours | none | `src/lib/docs/transformers-package.ts`, `src/lib/managed-tools/npm.ts` |
| PAN-8413 Versions on npm | no: asks npm for the versions of Overdeck and sends no data of yours | none | `src/lib/npm-versions.ts` |
| PAN-7821, PAN-8248, PAN-8332, PAN-8390, PAN-8411 | no: no new receiver | none | `src/lib/dashboard-restart-notice.ts` |
| PAN-8192, PAN-8193, PAN-8194, PAN-8197, PAN-8198, PAN-8199, PAN-8209, PAN-8214, PAN-8315 (telemetry) | no: new names of routes and tools only | P96, P97 | `packages/contracts/src/telemetry.ts` |

## Findings

The code does less here than a reader would expect. The text says what the code does today. When one of these is done, its blocks change.

- When Linear does not answer our check after Overdeck was removed inside Linear, the connection stays `active`, with its names, until a token request is refused. The 30 days of P43 start then.
