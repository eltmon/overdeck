/**
 * PAN-8186: the managed bot routes (`services/managed-bots/identity-directory.ts` holds the rules).
 *
 * - `GET /api/managed-bots` (`read:state`): every bot, tagged `managed` or `connected`.
 * - `GET /api/managed-bots/find?bot=<id or name>[&kind=managed]` (`read:state`): the one bot, or 409
 *   `ambiguous-bot` with the candidates.
 * - `POST /api/managed-bots/preview` `{ bot }`: what a create would save. Writes nothing.
 * - `POST /api/managed-bots` `{ bot, operationId }`: save a bot. Starts no session.
 * - `PATCH /api/managed-bots/:id` `{ changes, revision, operationId }`
 * - `POST /api/managed-bots/:id/state` `{ action, revision, operationId }`: pause, resume, archive, restore.
 *
 * Who may ask a bot for work, and who may approve (PAN-8187, `services/managed-bots/authority-admission.ts`):
 *
 * - `POST /api/managed-bots/:id/requests` (`tell`; also a teammate) `{ text, project?, operationId }`: ask for work.
 * - `GET /api/managed-bots/jobs/:id` (`read:state`; also a teammate): the caller's own job.
 * - `POST /api/managed-bots/jobs/:id/stop` (`operate`; also a teammate): stop it, and what it asked for.
 * - `POST /api/managed-bots/effects` (`tell`; only the session of a bot, `services/managed-bots/authority-effects.ts`)
 *   `{ action, resource, args?, revision?, operationId }`: one exact step.
 * - `POST /api/managed-bots/effects/:id/decide` (`approve`) `{ decision, digest }`: the operator's yes or no to it.
 * - `GET /api/managed-bots/authority` (`approve`): the operator's private view.
 * - `POST /api/managed-bots/:id/grants` `{ principal, rights, projects?, expiresInHours? }`: let somebody ask.
 * - `POST /api/managed-bots/grants/:id/revoke` (`approve`): take it away. Open jobs behind it stop.
 *
 * The chats of a person with a bot (PAN-8188, `services/managed-bots/chats-binding.ts`). All of them also for a teammate,
 * except adopting:
 *
 * - `GET /api/managed-bots/chats` (`read:state`): the chats the caller is in.
 * - `POST /api/managed-bots/:id/chats` (`tell`) `{ kind, title?, project?, thread?, operationId? }`: the caller's Home or a side chat.
 * - `GET /api/managed-bots/chats/:id[?before=<seq>]` (`read:state`): its messages, as far as the caller may read them.
 * - `POST /api/managed-bots/chats/:id/messages` (`tell`) `{ text, files?, operationId }`: 202 when it is stored.
 * - `POST /api/managed-bots/chats/:id/files` (`tell`) `{ name, type, contentBase64 }`: a file for a message that follows.
 * - `GET /api/managed-bots/files/:id` (`read:state`): the file of a message the caller may read, always as a download.
 * - `POST /api/managed-bots/chats/:id/state` (`tell`) `ManagedBotChatAction` (`services/managed-bots/chats-resume.ts`): cancel, retry, steer or
 *   interrupt a message; read, rename, close or reopen the chat.
 * - `POST /api/managed-bots/chats/:id/invite` and `/remove` (`tell`) `{ principal }`: who else is in a side chat.
 * - `POST /api/managed-bots/:id/chats/preview-adoption` `{ conversation }` and `/adopt` `{ conversation, kind, token }`: go on with an
 *   existing conversation. The operator in person.
 *
 * Sharing a bot with named people (PAN-8198, `services/managed-bots/rooms-membership.ts`). Accepting and everything that reads or starts shared work also for a
 * teammate. `host` names a linked computer that shares a bot with the operator of this one:
 *
 * - `GET /api/managed-bots/shared` (`read:state`): the bots that are shared with the caller, here and on linked computers.
 * - `POST /api/managed-bots/:id/invites` `{ principal, role, projects?, expiresInHours?, operationId }`: the operator in person. The code is in this answer only.
 * - `POST /api/managed-bots/invites/:id/withdraw`: the operator in person.
 * - `POST /api/managed-bots/invites/accept` (`tell`) `{ code }`: counts once, for the person it was made for.
 * - `GET /api/managed-bots/:id/members` (`read:state`): who is in.
 * - `POST /api/managed-bots/members/:id/change` `{ action, role?, revision, operationId }`: pause, resume, revoke or role. The operator in person.
 * - `POST /api/managed-bots/:id/shared` (`tell`) `{ text, title?, project?, operationId, host? }`: start shared work.
 * - `GET /api/managed-bots/:id/shared[?host=]` and `GET /api/managed-bots/shared/:id[?before=][&host=]` (`read:state`): the shared work; one piece with its messages.
 * - `GET /api/managed-bots/:id/shared/events` (`read:state`): `SharedManagedBotEvent` as server-sent events, until the caller is out.
 *
 * One bot asks another one (PAN-8198, `services/managed-bots/rooms-handoff.ts`), also for a teammate and the session of a bot:
 *
 * - `POST /api/managed-bots/handoffs` (`tell`) `{ bot?, to, kind?, text, project?, files?, operationId }`: `to` is `<computer>/<bot>`. A session names no bot.
 * - `GET /api/managed-bots/handoffs?bot=` and `GET /api/managed-bots/handoffs/:id` (`read:state`): what the caller may see of them. A session also gets whom it can ask.
 * - `POST /api/managed-bots/handoffs/:id/cancel` (`operate`): `cancel` in the answer says whether the other computer has confirmed it.
 * - `GET /api/managed-bots/:id/peers` and `POST /api/managed-bots/:id/peers` (admin) a `ManagedBotPeer` and `operationId`: which bots the operator connected.
 * - `/api/machines/work/bot-handoffs…`: the door for linked computers; see that module.
 *
 * Rooms of people and bots (PAN-8198, `services/managed-bots/rooms-posts.ts`). Those without "admin" also for a teammate and the operator
 * of a linked computer; `host` in the query or the body names the linked computer that keeps the room:
 *
 * - `GET /api/managed-bots/rooms` and `GET /api/managed-bots/rooms/:id?host=&before=` (`read:state`): the rooms of the caller, and one with its posts.
 * - `POST /api/managed-bots/rooms` (admin) `{ name, project?, members?, operationId }`, `GET /api/managed-bots/rooms/candidates` (admin): who can be in one.
 * - `POST /api/managed-bots/rooms/:id/change` (admin) `{ action: add | remove | role | close, member?, role?, revision, operationId }`.
 * - `POST /api/managed-bots/rooms/:id/posts` (`tell`) `{ text, parent?, direct?, kind?, files?, at?, operationId, host? }`: 409 `ambiguous-name` keeps nothing.
 * - `POST /api/managed-bots/rooms/:id/files` (`tell`) and `GET /api/managed-bots/rooms/files/:id?host=` (`read:state`).
 * - `POST /api/managed-bots/rooms/:id/stop` (`operate`) `{ what: waiting | running | scheduled, post?, host? }`.
 * - `POST /api/managed-bots/rooms/:id/delete` (`operate`) `{ what: post, post, host? }`: the operator in person any post they can read, everybody else their own.
 *
 * The instructions and notes of a bot (PAN-8189, `services/managed-bots/memory-storage.ts`), also for a teammate. The service
 * decides what the caller reads and writes, and the session of a bot reaches none of them:
 *
 * - `GET /api/managed-bots/:id/memory` (`read:state`): the notes the caller may read.
 * - `POST /api/managed-bots/:id/memory` (`tell`) `{ kind, project?, text, operationId }`: add one.
 * - `GET /api/managed-bots/memory/:id` (`read:state`): its history, for who may change it.
 * - `POST /api/managed-bots/memory/:id/change` (`tell`) `ManagedBotNoteChange`: edit, undo or delete; 409 when it was changed since.
 * - `GET /api/managed-bots/:id/context?audience=me|others[&project=<key>]` (`read:state`): what the bot is told in such a chat.
 *
 * What a bot promised to do (PAN-8190, `services/managed-bots/items-commitments.ts`), also for a teammate and for the session of a
 * bot. Somebody who may not read an item gets the answer for one that does not exist:
 *
 * - `GET /api/managed-bots/items[?bot=<id>]` (`read:state`): the items the caller may see.
 * - `GET /api/managed-bots/items/:id` (`read:state`): one, with its history.
 * - `POST /api/managed-bots/:id/items` (`tell`) `ManagedBotItemInput`: file one. The same event gives the same item again.
 * - `POST /api/managed-bots/items/:id/change` (`tell`) `ManagedBotItemChange`: 409 `stale-version` when it was changed since.
 * - `POST /api/managed-bots/items/:id/state` (`tell`) `ManagedBotItemMove` (`services/managed-bots/items-resume.ts`): start, wait,
 *   ask, answer, reply, assign, done, cancel. Only the operator in person answers a question.
 *
 * Sending an issue or a pull request to a bot (PAN-8191, `services/managed-bots/work-dispatch.ts`), also for a teammate:
 *
 * - `POST /api/managed-bots/:id/work` (`tell`) `ManagedBotWorkInput`: 202 with the chat, or with the agent that works on the issue already.
 * - `GET /api/managed-bots/work/targets?target=<address or id>` (`read:state`): which bots can take it, and why the others cannot.
 *
 * What becomes of it (`services/managed-bots/work-supervise.ts`). The session of a bot reads the work of its own chat, and asks for a start with
 * `POST /api/managed-bots/effects`, action `issue.start` or `workers.start`:
 *
 * - `GET /api/managed-bots/work[?bot=][&issue=][&chat=]` and `GET /api/managed-bots/work/:id` (`read:state`): the issue, pull requests, workers, reports.
 * - `POST /api/managed-bots/work/:id/stop` (`operate`): start no more workers for it and stop those that run. The agent of the issue goes on.
 *
 * Rules that give a bot work at a time (PAN-8192, `services/managed-bots/automation-rules.ts`), also for a teammate and for the
 * session of a bot, which can propose rules and pause them:
 *
 * - `GET /api/managed-bots/rules[?bot=<id>]` and `GET /api/managed-bots/rules/:id` (`read:state`): the rules the caller may see; one with its preview and runs.
 * - `GET /api/managed-bots/rules/rooms` (`read:state`): the threads of connected chats the caller can choose for the answers of a rule.
 * - `POST /api/managed-bots/:id/rules/preview` (`tell`) `ManagedBotRuleInput`: what saving it would make. Writes nothing.
 * - `POST /api/managed-bots/:id/rules` (`tell`) `ManagedBotRuleInput` and `operationId`: save a draft.
 * - `POST /api/managed-bots/rules/:id/change` (`tell`) `ManagedBotRuleChange`: edit, enable, pause, run or remove, and cancel or rerun one run. Only the operator in
 *   person enables one, and repeats the digest of what they read.
 *
 * What a bot may spend (PAN-8193, `services/managed-bots/upkeep-limits.ts`). The operator only:
 *
 * - `GET /api/managed-bots/:id/limits` (`read:costs`): its budget, what it has spent and why it waits. All bots together: `GET /api/costs/managed-bots`.
 * - `POST /api/managed-bots/:id/limits` `{ budget, revision, operationId }`: the operator in person; 409 `stale-revision` when it was changed since.
 *
 * What a bot suggests to do next (PAN-8193, `services/managed-bots/upkeep-suggest.ts`). The operator in person only:
 *
 * - `GET /api/managed-bots/:id/look`: when it looks around, the last times, and what it suggests.
 * - `POST /api/managed-bots/:id/look` `ManagedBotLookChange`: show what settings would do, save them (409 `stale-revision`), or look around once now.
 * - `POST /api/managed-bots/next-steps/:id/decide` `ManagedBotStepDecision`: dismiss, snooze or start one; 409 `stale-version`.
 *
 * How a bot tidies its memory (PAN-8193, `services/managed-bots/upkeep-tidy.ts`). The operator in person only:
 *
 * - `GET /api/managed-bots/:id/tidy`: when it does, the last times, what it proposes and what was done.
 * - `POST /api/managed-bots/:id/tidy` `ManagedBotTidyRequest`: save the settings (409 `stale-revision`), or tidy once now.
 * - `POST /api/managed-bots/tidy-changes/:id/decide` `ManagedBotTidyDecision`: accept or reject a proposal, or undo it; 409 `outdated` or `changed-since` when the
 *   note is another one by now.
 *
 * Which bot gets the messages of a connected chat or tracker (PAN-8194, `services/managed-bots/routes-setup.ts`). The operator in person only:
 *
 * - `GET /api/managed-bots/routes`: the connected bots, and the accounts they can be connected to.
 * - `GET /api/managed-bots/routes/:id/deliveries`: what went to the threads of a route lately, without the words.
 * - `GET /api/managed-bots/chats/:id/deliveries`: the same for one chat.
 * - `POST /api/managed-bots/:id/routes/preview` `ManagedBotRouteInput` without `operationId`: what connecting would do. Sends and writes nothing.
 * - `POST /api/managed-bots/:id/routes` `ManagedBotRouteInput`: connect the bot; 409 `place-taken` when another bot has the place.
 * - `POST /api/managed-bots/routes/:id/change` `ManagedBotRouteChange`: edit, switch to another bot, or disconnect; 409 `stale-version`.
 *
 * Telegram and Discord bots that the operator connected with a token of their own (PAN-8195, `services/managed-bots/messengers-setup.ts`), and Feishu and Lark
 * apps with their id and secret and Messages on a Mac (PAN-8196, `services/managed-bots/localchat-lark.ts` and `localchat-messages.ts`), where `:id` is
 * `<provider>:<id of the bot there>`. The operator in person only, and no answer has a token:
 *
 * - `GET /api/managed-bots/messengers`: the connected ones, how their receivers do, and who is on their lists.
 * - `POST /api/managed-bots/messengers/check` `{ provider, token }`: whose token it is. Changes nothing, here or there.
 * - `POST /api/managed-bots/messengers` `ManagedBotMessengerInput`: connect it, or give it a new token; 409 `webhook-set` until its host is confirmed.
 * - `POST /api/managed-bots/messengers/:id/change` `ManagedBotMessengerChange`: disconnect, or take somebody off the list; 409 `stale-version`.
 * - `POST /api/managed-bots/messengers/:id/code` `{ for }`: a link that counts once, for the operator's own account or for somebody else.
 * - `POST /api/managed-bots/messengers/:id/test` `{ operationId }`: one fixed sentence to the operator's own chat with it.
 *
 * The accounts of outside services that the operator connected for one bot (PAN-8197, `services/managed-bots/apps-grants.ts`). The operator in person only, and
 * no answer has a credential:
 *
 * - `GET /api/managed-bots/:id/apps` `ManagedBotAppsView`: the accounts of the bot, and what can be connected.
 * - `POST /api/managed-bots/apps/providers` `ManagedBotAppProviderInput`: save or forget what the operator has at Google or Composio, for all bots here.
 * - `POST /api/managed-bots/:id/apps` `ManagedBotAppInput`: begin a connection. It gives the bot no tool.
 * - `POST /api/managed-bots/apps/:id/change` `ManagedBotAppChange`: sign in, finish, limit, test or disconnect; 409 `stale-version`, and 202 while the person is not done.
 *
 * Ready-made jobs for bots (PAN-8199, `services/managed-bots/library-catalog.ts`). The operator looks, and only the operator in person makes and updates:
 *
 * - `GET /api/managed-bots/library` `ManagedBotLibrary`: the jobs, and the bots that were made from one.
 * - `POST /api/managed-bots/library/:id/preview` `ManagedBotJobChoices`: what would be made, what is missing and a first result. Writes nothing.
 * - `POST /api/managed-bots/library/:id/create` `ManagedBotJobChoices` and `operationId`: a bot, its instructions and a draft of its rule.
 * - `POST /api/managed-bots/:id/library` `{}` or `{ digest, operationId }`: how the bot stands to its job, and the update that was shown; 409 `stale-version`.
 *
 * Taking over a bot from another tool, and its export (PAN-8199, `services/managed-bots/library-import.ts`). Only the operator in person:
 *
 * - `POST /api/managed-bots/imports/preview` `ManagedBotImportFrom`: everything that would be saved, and what is left out. Writes nothing.
 * - `POST /api/managed-bots/imports` `ManagedBotImportAccept`: saves the parts that were taken; 409 `stale-version` when it is not what was shown.
 * - `POST /api/managed-bots/imports/:id/undo`: takes an import back. What somebody changed since then stays.
 * - `GET /api/managed-bots/:id/imports` `ManagedBotImports`, and `POST /api/managed-bots/:id/imported-skills` `ManagedBotSkillDecision`.
 * - `GET /api/managed-bots/:id/export` `ManagedBotExport`: without credentials, rights, people or chats.
 *
 * The report of a specialist (PAN-8199, `services/managed-bots/library-specialists.ts`), also for a teammate, with the projects that the caller may use:
 *
 * - `GET /api/managed-bots/:id/specialist` (`read:state`) `ManagedBotSpecialistReport`, and `GET /api/managed-bots/specialist` for the session of such a bot.
 * - `POST /api/managed-bots/:id/specialist` (`tell`) `ManagedBotSpecialistSend`: a finding as work for the bot, or for the agent that runs; 409 `stale-version`.
 *
 * How the operator arranged the bots (PAN-8200, `services/managed-bots/surfaces-layout.ts`). It gives access to nothing:
 *
 * - `GET /api/managed-bots/layout` (`read:state`) `ManagedBotLayoutView`: folders, order, pins and icons.
 * - `GET /api/managed-bots/habits?bot=` (`read:state`) and `POST /api/managed-bots/habits` (`admin`, the operator in person): what counts for a request
 *   that does not say how to steer, track or delegate (`services/managed-bots/surfaces-habits.ts`).
 * - `POST /api/managed-bots/layout` (`tell`) `{ layout, revision, operationId }`: 409 `stale-revision` with the layout there is now.
 *
 * The three doors for a linked computer whose bot works here are in `services/managed-bots/chats-host.ts`.
 *
 * Adopting, the four writes, the grant, the budget, what a bot suggests, how it tidies, where it is connected, its accounts, the connected messengers and the library have no row in `route-scopes.ts`: an `admin` credential only, and the services
 * refuse every credential that is not the operator's as well. Answers are `no-store`.
 *
 * Skills, connected tools and suggestions (PAN-8189, `services/managed-bots/memory-abilities.ts`):
 *
 * - `GET /api/managed-bots/abilities`, `GET /api/managed-bots/abilities/skill?name=[&file=]` (`read:state`) and
 *   `POST /api/managed-bots/suggestions` (`tell`) `{ kind, text, operationId }`: only the session of a bot. It calls a connected
 *   tool with `POST /api/managed-bots/effects`, action `tool.call`.
 * - `GET /api/managed-bots/:id/abilities` (`read:state`; also a teammate): what the bot can use, where the caller may ask it.
 * - `POST /api/managed-bots/:id/tools/offers` `{ account }`: what an account offers now.
 * - `POST /api/managed-bots/:id/tools` `{ account, operation, definition, asks?, operationId }`: let the bot use one operation.
 * - `POST /api/managed-bots/tools/:id/revoke` (`approve`): take it away. It counts from the next call on.
 * - `POST /api/managed-bots/suggestions/:id/decide` (`tell`; also a teammate, for their own notes) `{ decision, text?, revision? }`.
 */
import type { SharedManagedBot } from '@overdeck/contracts';
import { Effect, Layer, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { MANAGED_BOT_TOOL_CALL } from '../../../lib/overdeck/managed-bot-ability-records.js';
import { endStreamOnDeviceRevocation } from '../device-connections.js';
import { jsonResponse } from '../http-helpers.js';
import { grantsManagedBotApps, type ManagedBotApps, MANAGED_BOT_APP_CONNECT } from '../services/managed-bots/apps-grants.js';
import { admissionManagedBotAuthority, type ManagedBotAdmission } from '../services/managed-bots/authority-admission.js';
import { defaultManagedBotEffectsDeps, effectsManagedBotAuthority, type ManagedBotEffects } from '../services/managed-bots/authority-effects.js';
import { abilitiesManagedBotMemory, defaultManagedBotAbilitiesDeps, type ManagedBotAbilitiesService, managedBotToolExecutor } from '../services/managed-bots/memory-abilities.js';
import { defaultManagedBotEventsDeps, eventsManagedBotAutomation } from '../services/managed-bots/automation-events.js';
import { defaultManagedBotDeliveryDeps, deliverManagedBotRuns } from '../services/managed-bots/automation-delivery.js';
import { defaultManagedBotRulesDeps, type ManagedBotRules, rulesManagedBotAutomation } from '../services/managed-bots/automation-rules.js';
import { defaultManagedBotRunsDeps, runManagedBotAutomation } from '../services/managed-bots/automation-runs.js';
import { bindingManagedBotChats, defaultManagedBotChatsDeps, type ManagedBotChats } from '../services/managed-bots/chats-binding.js';
import { hostManagedBotChats, type ManagedBotChatHost } from '../services/managed-bots/chats-host.js';
import { type ManagedBotChatResume, resumeManagedBotChats } from '../services/managed-bots/chats-resume.js';
import { directoryManagedBotIdentity, type ManagedBotAnswer, type ManagedBotDirectory } from '../services/managed-bots/identity-directory.js';
import { commitmentsManagedBotItems, type ManagedBotCommitments } from '../services/managed-bots/items-commitments.js';
import { defaultManagedBotItemResumeDeps, type ManagedBotItemResume, resumeManagedBotItems } from '../services/managed-bots/items-resume.js';
import { catalogManagedBotLibrary, type ManagedBotLibraryService } from '../services/managed-bots/library-catalog.js';
import { importManagedBotLibrary, type ManagedBotImportService } from '../services/managed-bots/library-import.js';
import { type ManagedBotSpecialists, releasedWorkOnly, specialistsManagedBotLibrary } from '../services/managed-bots/library-specialists.js';
import { type ManagedBotMemoryStorage, storageManagedBotMemory } from '../services/managed-bots/memory-storage.js';
import { dispatchManagedBotWork, type ManagedBotWorkDispatch } from '../services/managed-bots/work-dispatch.js';
import { defaultManagedBotWorkSuperviseDeps, type ManagedBotWorkSupervision, superviseManagedBotWork, withOpenWork } from '../services/managed-bots/work-supervise.js';
import { limitsManagedBotUpkeep, type ManagedBotLimitsService } from '../services/managed-bots/upkeep-limits.js';
import { approvalGate } from '../services/approval-gate.js';
import { forgetMessengerAccount } from '../services/managed-bots/messengers-door.js';
import { defaultMessengerHost, type ManagedBotMessengerSetup, setupManagedBotMessengers } from '../services/managed-bots/messengers-setup.js';
import { larkManagedBotLocalchat } from '../services/managed-bots/localchat-lark.js';
import { messagesManagedBotLocalchat } from '../services/managed-bots/localchat-messages.js';
import { listLinkedMacs } from './fleet-awareness.js';
import { discordManagedBotMessengers } from '../services/managed-bots/messengers-discord.js';
import { telegramManagedBotMessengers } from '../services/managed-bots/messengers-telegram.js';
import { type ManagedBotRouteSetup, setupManagedBotRoutes } from '../services/managed-bots/routes-setup.js';
import { defaultManagedBotRouteSetupDeps } from '../services/managed-bots/routes-setup-deps.js';
import { handoffManagedBotRooms, type ManagedBotHandoffs } from '../services/managed-bots/rooms-handoff.js';
import { type ManagedBotMembership, membershipManagedBotRooms } from '../services/managed-bots/rooms-membership.js';
import { defaultManagedBotRoomDeps, type ManagedBotRooms, postsManagedBotRooms } from '../services/managed-bots/rooms-posts.js';
import { threadManagedBotRoutes } from '../services/managed-bots/routes-thread.js';
import { defaultManagedBotReplyDeps, MANAGED_BOT_THREAD_FILE, replyManagedBotRoutes } from '../services/managed-bots/routes-reply.js';
import { sayOnGitHub } from '../services/managed-bots/routes-rooms.js';
import { defaultTrackerManagedBotRoutesDeps, trackerManagedBotRoutes } from '../services/managed-bots/routes-tracker.js';
import { habitsManagedBotSurfaces, type ManagedBotHabitsService } from '../services/managed-bots/surfaces-habits.js';
import { layoutManagedBotSurfaces, type ManagedBotLayoutService } from '../services/managed-bots/surfaces-layout.js';
import { type ManagedBotSuggestions, suggestManagedBotUpkeep } from '../services/managed-bots/upkeep-suggest.js';
import { type ManagedBotTidying, tidyManagedBotUpkeep } from '../services/managed-bots/upkeep-tidy.js';
import { servedManagedBotDoor } from '../services/managed-bots/served-door.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = (answer: ManagedBotAnswer) => noStore(jsonResponse(answer.body, { status: answer.status }));

/** The parsed body, or undefined when it is not JSON (the service answers 400). */
function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

const read = (run: (credential: DashboardCredential | null, query: URLSearchParams, id: string) => Promise<ManagedBotAnswer>) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnauthorizedDashboardRequest(request);
  if (authError) return noStore(authError);
  const url = HttpServerRequest.toURL(request);
  const query = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
  const id = (yield* HttpRouter.params)['id'] ?? '';
  return answered(yield* Effect.promise(() => run(resolveRequestCredential(request), query, id)));
}));

const write = (run: (credential: DashboardCredential | null, id: string, body: unknown) => Promise<ManagedBotAnswer>) => httpHandler(Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authError = rejectUnsafeDashboardMutationRequest(request);
  if (authError) return noStore(authError);
  const id = (yield* HttpRouter.params)['id'] ?? '';
  const body = parseJson(yield* request.text);
  return answered(yield* Effect.promise(() => run(resolveRequestCredential(request), id, body)));
}));

export function makeManagedBotsRouteLayer(directory: ManagedBotDirectory) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots', read((credential) => directory.list(credential))),
    HttpRouter.add('GET', '/api/managed-bots/find', read((credential, query) => directory.find(credential, query.get('bot') ?? '', query.get('kind') === 'managed'))),
    HttpRouter.add('POST', '/api/managed-bots/preview', write((credential, _id, body) => directory.preview(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots', write((credential, _id, body) => directory.create(credential, body))),
    HttpRouter.add('PATCH', '/api/managed-bots/:id', write((credential, id, body) => directory.edit(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/state', write((credential, id, body) => directory.setState(credential, id, body))),
  );
}

export function makeManagedBotAuthorityRouteLayer(admission: ManagedBotAdmission, effects: ManagedBotEffects) {
  return Layer.mergeAll(
    HttpRouter.add('POST', '/api/managed-bots/:id/requests', write((credential, id, body) => admission.request({ via: 'credential', credential }, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/jobs/:id', read((credential, _query, id) => admission.job(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/jobs/:id/stop', write((credential, id) => admission.stop(credential, id))),
    HttpRouter.add('GET', '/api/managed-bots/authority', read((credential) => {
      effects.reconcile();
      return admission.overview(credential);
    })),
    HttpRouter.add('POST', '/api/managed-bots/:id/grants', write((credential, id, body) => admission.grant(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/grants/:id/revoke', write((credential, id) => admission.revoke(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/effects', write((credential, _id, body) => effects.propose(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/effects/:id/decide', write((credential, id, body) => effects.decide(credential, id, body))),
  );
}

const UNKNOWN_FILE: ManagedBotAnswer = { status: 404, body: { error: 'There is no such file.', code: 'unknown-file' } };
/** Somebody else put it here, so a browser must never show it as a page of this server. */
const download = (file: { readonly name: string; readonly bytes: Uint8Array }) => noStore(HttpServerResponse.uint8Array(file.bytes, {
  contentType: 'application/octet-stream',
  headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'X-Content-Type-Options': 'nosniff' },
}));

export function makeManagedBotChatsRouteLayer(chats: ManagedBotChats, resume: Pick<ManagedBotChatResume, 'act'>) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/chats', read((credential) => chats.list(credential))),
    HttpRouter.add('POST', '/api/managed-bots/:id/chats', write((credential, id, body) => chats.open(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/chats/:id', read((credential, query, id) => chats.read(credential, id, query))),
    HttpRouter.add('POST', '/api/managed-bots/chats/:id/files', write((credential, id, body) => chats.addFile(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/files/:id', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const file = yield* Effect.promise(() => chats.file(resolveRequestCredential(request), id));
      return file ? download(file) : answered(UNKNOWN_FILE);
    }))),
    HttpRouter.add('POST', '/api/managed-bots/chats/:id/messages', write((credential, id, body) => chats.send(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/chats/:id/state', write((credential, id, body) => resume.act(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/chats/:id/invite', write((credential, id, body) => chats.invite(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/chats/:id/remove', write((credential, id, body) => chats.remove(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/chats/preview-adoption', write((credential, id, body) => chats.previewAdoption(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/chats/adopt', write((credential, id, body) => chats.adopt(credential, id, body))),
  );
}

export function makeManagedBotMembershipRouteLayer(membership: ManagedBotMembership) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/shared', read((credential) => membership.listShared(credential))),
    HttpRouter.add('GET', '/api/managed-bots/shared/:id', read((credential, query, id) => membership.read(credential, id, query))),
    HttpRouter.add('POST', '/api/managed-bots/:id/invites', write((credential, id, body) => membership.invite(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/invites/accept', write((credential, _id, body) => membership.accept(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/invites/:id/withdraw', write((credential, id) => membership.withdraw(credential, id))),
    HttpRouter.add('GET', '/api/managed-bots/:id/members', read((credential, _query, id) => membership.members(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/members/:id/change', write((credential, id, body) => membership.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/shared', write((credential, id, body) => membership.start(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/:id/shared', read((credential, query, id) => membership.work(credential, id, query))),
    HttpRouter.add('GET', '/api/managed-bots/:id/shared/events', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const credential = resolveRequestCredential(request);
      const events = yield* Effect.promise(() => membership.subscribe(credential, id));
      if (!events) return answered({ status: 404, body: { error: 'There is no such bot.', code: 'unknown-bot' } });
      const body = Stream.fromReadableStream<Uint8Array, unknown>({ evaluate: () => events, onError: (error) => error });
      return HttpServerResponse.stream(endStreamOnDeviceRevocation(body, credential), {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' },
      });
    }))),
  );
}

export function makeManagedBotHandoffRouteLayer(handoffs: ManagedBotHandoffs) {
  return Layer.mergeAll(
    HttpRouter.add('POST', '/api/managed-bots/handoffs', write((credential, _id, body) => handoffs.ask(credential, body))),
    HttpRouter.add('GET', '/api/managed-bots/handoffs', read((credential, query) => handoffs.list(credential, query))),
    HttpRouter.add('GET', '/api/managed-bots/handoffs/:id', read((credential, _query, id) => handoffs.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/handoffs/:id/cancel', write((credential, id) => handoffs.cancel(credential, id))),
    HttpRouter.add('GET', '/api/managed-bots/:id/peers', read((credential, _query, id) => handoffs.peers(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/peers', write((credential, id, body) => handoffs.setPeer(credential, id, body))),
    HttpRouter.add('POST', '/api/machines/work/bot-handoffs/check', write((credential, _id, body) => handoffs.check(credential, body))),
    HttpRouter.add('POST', '/api/machines/work/bot-handoffs', write((credential, _id, body) => handoffs.receive(credential, body))),
    HttpRouter.add('GET', '/api/machines/work/bot-handoffs/:id', read((credential, _query, id) => handoffs.state(credential, id))),
    HttpRouter.add('POST', '/api/machines/work/bot-handoffs/:id/cancel', write((credential, id, body) => handoffs.cancelled(credential, id, body))),
  );
}

export function makeManagedBotRoomsRouteLayer(rooms: ManagedBotRooms) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/rooms', read((credential) => rooms.list(credential))),
    HttpRouter.add('GET', '/api/managed-bots/rooms/candidates', read((credential) => rooms.candidates(credential))),
    HttpRouter.add('POST', '/api/managed-bots/rooms', write((credential, _id, body) => rooms.create(credential, body))),
    HttpRouter.add('GET', '/api/managed-bots/rooms/:id', read((credential, query, id) => rooms.read(credential, id, query))),
    HttpRouter.add('POST', '/api/managed-bots/rooms/:id/change', write((credential, id, body) => rooms.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/rooms/:id/posts', write((credential, id, body) => rooms.post(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/rooms/:id/files', write((credential, id, body) => rooms.addFile(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/rooms/:id/stop', write((credential, id, body) => rooms.stopWork(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/rooms/:id/delete', write((credential, id, body) => rooms.remove(credential, id, body))),
    HttpRouter.add('POST', '/api/machines/work/bot-handoffs/:id/delete', write((credential, id, body) => rooms.deleteRequest(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/rooms/files/:id', httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return noStore(authError);
      const url = HttpServerRequest.toURL(request);
      const query = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
      const id = (yield* HttpRouter.params)['id'] ?? '';
      const credential = resolveRequestCredential(request);
      const file = yield* Effect.promise(() => rooms.file(credential, id, query));
      if (!file) return answered(UNKNOWN_FILE);
      // A linked computer gives it to the browser of its own operator.
      return credential?.kind === 'machine' ? answered({ status: 200, body: { name: file.name, type: file.type, contentBase64: file.bytes.toString('base64') } }) : download(file);
    }))),
  );
}

export function makeManagedBotMemoryRouteLayer(memory: ManagedBotMemoryStorage) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/:id/memory', read((credential, _query, id) => memory.list(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/memory', write((credential, id, body) => memory.add(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/memory/:id', read((credential, _query, id) => memory.history(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/memory/:id/change', write((credential, id, body) => memory.change(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/:id/context', read((credential, query, id) => memory.preview(credential, id, query))),
    HttpRouter.add('POST', '/api/managed-bots/suggestions/:id/decide', write((credential, id, body) => memory.decide(credential, id, body))),
  );
}

export function makeManagedBotAbilitiesRouteLayer(abilities: ManagedBotAbilitiesService) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/abilities', read((credential) => abilities.own(credential))),
    HttpRouter.add('GET', '/api/managed-bots/abilities/skill', read((credential, query) => abilities.skill(credential, query))),
    HttpRouter.add('POST', '/api/managed-bots/suggestions', write((credential, _id, body) => abilities.suggest(credential, body))),
    HttpRouter.add('GET', '/api/managed-bots/:id/abilities', read((credential, _query, id) => abilities.view(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/tools/offers', write((credential, id, body) => abilities.offers(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/tools', write((credential, id, body) => abilities.allow(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/tools/:id/revoke', write((credential, id) => abilities.revoke(credential, id))),
  );
}

export function makeManagedBotItemsRouteLayer(items: ManagedBotCommitments, resume: Pick<ManagedBotItemResume, 'act'>) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/items', read((credential, query) => items.list(credential, query))),
    HttpRouter.add('GET', '/api/managed-bots/items/:id', read((credential, _query, id) => items.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/items', write((credential, id, body) => items.create(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/items/:id/change', write((credential, id, body) => items.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/items/:id/state', write((credential, id, body) => resume.act(credential, id, body))),
  );
}

export function makeManagedBotWorkRouteLayer(work: ManagedBotWorkDispatch, supervision: Pick<ManagedBotWorkSupervision, 'list' | 'read' | 'stopWork'>) {
  return Layer.mergeAll(
    HttpRouter.add('POST', '/api/managed-bots/:id/work', write((credential, id, body) => work.dispatch(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/work/targets', read((credential, query) => work.check(credential, query))),
    HttpRouter.add('GET', '/api/managed-bots/work', read((credential, query) => supervision.list(credential, query))),
    HttpRouter.add('GET', '/api/managed-bots/work/:id', read((credential, _query, id) => supervision.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/work/:id/stop', write((credential, id) => supervision.stopWork(credential, id))),
  );
}

export function makeManagedBotRulesRouteLayer(rules: ManagedBotRules) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/rules', read((credential, query) => rules.list(credential, query))),
    HttpRouter.add('GET', '/api/managed-bots/rules/rooms', read((credential) => rules.listRooms(credential))),
    HttpRouter.add('GET', '/api/managed-bots/rules/:id', read((credential, _query, id) => rules.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/rules/preview', write((credential, id, body) => rules.preview(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/rules', write((credential, id, body) => rules.save(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/rules/:id/change', write((credential, id, body) => rules.change(credential, id, body))),
  );
}

export function makeManagedBotLimitsRouteLayer(limits: ManagedBotLimitsService) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/:id/limits', read((credential, _query, id) => limits.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/limits', write((credential, id, body) => limits.change(credential, id, body))),
  );
}

export function makeManagedBotLookRouteLayer(suggestions: Pick<ManagedBotSuggestions, 'read' | 'change' | 'decide'>) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/:id/look', read((credential, _query, id) => suggestions.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/look', write((credential, id, body) => suggestions.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/next-steps/:id/decide', write((credential, id, body) => suggestions.decide(credential, id, body))),
  );
}

export function makeManagedBotTidyRouteLayer(tidying: Pick<ManagedBotTidying, 'read' | 'change' | 'decide'>) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/:id/tidy', read((credential, _query, id) => tidying.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/tidy', write((credential, id, body) => tidying.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/tidy-changes/:id/decide', write((credential, id, body) => tidying.decide(credential, id, body))),
  );
}

export function makeManagedBotRoutesRouteLayer(setup: ManagedBotRouteSetup) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/routes', read((credential) => setup.list(credential))),
    HttpRouter.add('GET', '/api/managed-bots/routes/:id/deliveries', read((credential, _query, id) => setup.deliveries(credential, id))),
    HttpRouter.add('GET', '/api/managed-bots/chats/:id/deliveries', read((credential, _query, id) => setup.deliveriesOfChat(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/routes/preview', write((credential, id, body) => setup.preview(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/routes', write((credential, id, body) => setup.connect(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/routes/:id/change', write((credential, id, body) => setup.change(credential, id, body))),
  );
}

export function makeManagedBotMessengersRouteLayer(setup: ManagedBotMessengerSetup) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/messengers', read((credential) => setup.list(credential))),
    HttpRouter.add('POST', '/api/managed-bots/messengers/check', write((credential, _id, body) => setup.check(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/messengers', write((credential, _id, body) => setup.connect(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/messengers/:id/change', write((credential, id, body) => setup.change(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/messengers/:id/code', write((credential, id, body) => setup.code(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/messengers/:id/test', write((credential, id, body) => setup.test(credential, id, body))),
  );
}

export function makeManagedBotAppsRouteLayer(apps: ManagedBotApps) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/:id/apps', read((credential, _query, id) => apps.view(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/apps/providers', write((credential, _id, body) => apps.provider(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/apps', write((credential, id, body) => apps.connect(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/apps/:id/change', write((credential, id, body) => apps.change(credential, id, body))),
  );
}

export function makeManagedBotLibraryRouteLayer(library: ManagedBotLibraryService) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/library', read((credential) => library.list(credential))),
    HttpRouter.add('POST', '/api/managed-bots/library/:id/preview', write((credential, id, body) => library.preview(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/library/:id/create', write((credential, id, body) => library.create(credential, id, body))),
    HttpRouter.add('POST', '/api/managed-bots/:id/library', write((credential, id, body) => library.update(credential, id, body))),
  );
}

export function makeManagedBotImportRouteLayer(imports: ManagedBotImportService) {
  return Layer.mergeAll(
    HttpRouter.add('POST', '/api/managed-bots/imports/preview', write((credential, _id, body) => imports.preview(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/imports', write((credential, _id, body) => imports.accept(credential, body))),
    HttpRouter.add('POST', '/api/managed-bots/imports/:id/undo', write((credential, id) => imports.undo(credential, id))),
    HttpRouter.add('GET', '/api/managed-bots/:id/imports', read((credential, _query, id) => imports.list(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/imported-skills', write((credential, id, body) => imports.decideSkill(credential, id, body))),
    HttpRouter.add('GET', '/api/managed-bots/:id/export', read((credential, _query, id) => imports.exportBot(credential, id))),
  );
}

export function makeManagedBotSpecialistsRouteLayer(specialists: ManagedBotSpecialists) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/specialist', read((credential) => specialists.own(credential))),
    HttpRouter.add('GET', '/api/managed-bots/:id/specialist', read((credential, _query, id) => specialists.read(credential, id))),
    HttpRouter.add('POST', '/api/managed-bots/:id/specialist', write((credential, id, body) => specialists.send(credential, id, body))),
  );
}

export function makeManagedBotHabitsRouteLayer(habits: ManagedBotHabitsService) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/habits', read((credential, query) => habits.read(credential, query))),
    HttpRouter.add('POST', '/api/managed-bots/habits', write((credential, _id, body) => habits.save(credential, body))),
  );
}

export function makeManagedBotLayoutRouteLayer(layout: ManagedBotLayoutService) {
  return Layer.mergeAll(
    HttpRouter.add('GET', '/api/managed-bots/layout', read((credential) => layout.read(credential))),
    HttpRouter.add('POST', '/api/managed-bots/layout', write((credential, _id, body) => layout.save(credential, body))),
  );
}

export function makeManagedBotHostRouteLayer(host: ManagedBotChatHost) {
  return Layer.mergeAll(
    HttpRouter.add('POST', '/api/machines/work/bot-turns', write((credential, _id, body) => host.turn(credential, body))),
    HttpRouter.add('GET', '/api/machines/work/bot-turns/:id', read((credential, query, id) => host.state(credential, id, Number(query.get('attempt'))))),
    HttpRouter.add('POST', '/api/machines/work/bot-turns/stop', write((credential, _id, body) => host.stop(credential, body))),
    HttpRouter.add('POST', '/api/machines/work/bot-turns/delete', write((credential, _id, body) => host.remove(credential, body))),
  );
}

const admission = admissionManagedBotAuthority();
const effectsDeps = defaultManagedBotEffectsDeps();
/** The accounts that the operator connected for a bot. `main.ts` puts its events behind the port. */
export const managedBotApps = grantsManagedBotApps(admission);
const abilitiesDeps = { ...defaultManagedBotAbilitiesDeps(), apps: managedBotApps.sources };
/** Started in the same place as the two below. The chats come after the broker, so the wake is looked up when it is used. */
export const managedBotWorkSupervision = superviseManagedBotWork(admission, defaultManagedBotWorkSuperviseDeps((chatId) => managedBotChatResume.wake(chatId)));
/** Takes the answers back to the threads they were asked in. Started in the same place. */
export const managedBotReply = replyManagedBotRoutes(admission, defaultManagedBotReplyDeps());
const effects = effectsManagedBotAuthority(admission, {
  ...effectsDeps,
  executors: { [MANAGED_BOT_THREAD_FILE]: managedBotReply.fileExecutor, ...withOpenWork(effectsDeps.executors, managedBotWorkSupervision), [MANAGED_BOT_TOOL_CALL]: managedBotToolExecutor(abilitiesDeps), [MANAGED_BOT_APP_CONNECT]: managedBotApps.askExecutor, ...releasedWorkOnly(managedBotWorkSupervision.executors) },
});
/** `main.ts` starts it on the one server that may talk to agents. */
export const managedBotChatResume = resumeManagedBotChats(admission, effects);
/** For callers of a published bot (`agent-serving.ts`). */
export const managedBotServedDoor = servedManagedBotDoor(admission, managedBotChatResume);

const chatsDeps = defaultManagedBotChatsDeps(managedBotChatResume.wake);
const chats = bindingManagedBotChats(admission, chatsDeps);
/** Bots that ask each other, here and on linked computers. Started in the same place. */
export const managedBotHandoffs = handoffManagedBotRooms(admission, managedBotChatResume, chatsDeps);
const membership = membershipManagedBotRooms(admission, chats);
/** People and bots in one conversation. Started in the same place. */
export const managedBotRooms = postsManagedBotRooms(admission, managedBotHandoffs, defaultManagedBotRoomDeps(async (credential) => {
  const { status, body } = await membership.listShared(credential);
  return status === 200 ? (body as { bots: SharedManagedBot[] }).bots : [];
}));
/** The messages of connected chats and trackers that are for a named bot; `main.ts` puts it behind the port. */
export const managedBotRoutes = threadManagedBotRoutes(admission, chatsDeps, managedBotChatResume.stopMessage);
/** The same for GitHub and Linear. */
export const managedBotTracker = trackerManagedBotRoutes(defaultTrackerManagedBotRoutesDeps(sayOnGitHub, () => managedBotReply.wake()));
/** Receive the messages of the connected Telegram, Discord, Feishu, Lark and Messages bots; `main.ts` starts them on the one server that may. */
export const managedBotMessengers = [telegramManagedBotMessengers(), discordManagedBotMessengers(), larkManagedBotLocalchat('feishu'), larkManagedBotLocalchat('lark'), messagesManagedBotLocalchat({ pairedMacs: () => listLinkedMacs() })] as const;
const items = commitmentsManagedBotItems(admission);
/** Started in the same place. */
export const managedBotItemResume = resumeManagedBotItems(admission, items, defaultManagedBotItemResumeDeps(managedBotChatResume.wake));

/** Started in the same place. */
export const managedBotDelivery = deliverManagedBotRuns(defaultManagedBotDeliveryDeps());
/** Started in the same place. */
export const managedBotRuns = runManagedBotAutomation(defaultManagedBotRunsDeps(managedBotChatResume.wake, managedBotDelivery.wake));
/** What a door of the server hears goes to the rules of the bots; `main.ts` puts it behind the port. */
export const managedBotEvents = eventsManagedBotAutomation(defaultManagedBotEventsDeps(managedBotRuns.wake));

/** Goes by the clock of the schedules; `main.ts` adds it there. */
export const managedBotSuggestions = suggestManagedBotUpkeep(admission, chats);
/** The same. */
export const managedBotTidying = tidyManagedBotUpkeep(admission);

const directory = directoryManagedBotIdentity();
const memory = storageManagedBotMemory(admission);
const work = dispatchManagedBotWork(admission, chats);
const rules = rulesManagedBotAutomation(admission, defaultManagedBotRulesDeps(managedBotRuns.wake, managedBotChatResume.stopMessage));

export const managedBotsRouteLayer = Layer.mergeAll(
  makeManagedBotsRouteLayer(directory),
  makeManagedBotAuthorityRouteLayer(admission, effects),
  makeManagedBotChatsRouteLayer(chats, managedBotChatResume),
  makeManagedBotMembershipRouteLayer(membership),
  makeManagedBotHandoffRouteLayer(managedBotHandoffs),
  makeManagedBotRoomsRouteLayer(managedBotRooms),
  makeManagedBotMemoryRouteLayer(memory),
  makeManagedBotAbilitiesRouteLayer(abilitiesManagedBotMemory(admission, abilitiesDeps)),
  makeManagedBotAppsRouteLayer(managedBotApps),
  makeManagedBotItemsRouteLayer(items, managedBotItemResume),
  makeManagedBotWorkRouteLayer(work, managedBotWorkSupervision),
  makeManagedBotRulesRouteLayer(rules),
  makeManagedBotLibraryRouteLayer(catalogManagedBotLibrary(admission, { directory, memory, rules })),
  makeManagedBotImportRouteLayer(importManagedBotLibrary(admission, { directory, memory, rules })),
  makeManagedBotSpecialistsRouteLayer(specialistsManagedBotLibrary(admission, work)),
  makeManagedBotLimitsRouteLayer(limitsManagedBotUpkeep(admission)),
  makeManagedBotLookRouteLayer(managedBotSuggestions),
  makeManagedBotTidyRouteLayer(managedBotTidying),
  makeManagedBotRoutesRouteLayer(setupManagedBotRoutes(admission, defaultManagedBotRouteSetupDeps(managedBotChatResume.stopMessage))),
  makeManagedBotMessengersRouteLayer(setupManagedBotMessengers(admission, { adapters: managedBotMessengers, now: Date.now, host: defaultMessengerHost, stopMessage: managedBotChatResume.stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(approvalGate, ref) })),
  makeManagedBotHabitsRouteLayer(habitsManagedBotSurfaces(admission)),
  makeManagedBotLayoutRouteLayer(layoutManagedBotSurfaces(admission)),
  makeManagedBotHostRouteLayer(hostManagedBotChats(managedBotChatResume)),
);
