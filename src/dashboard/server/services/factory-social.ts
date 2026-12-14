/**
 * Team notes, mentions, follows, pins, snoozes, the Team inbox and team presence of shared projects
 * (PRD PAN-6521 D-2..D-15).
 *
 * A shared project is one `team-links.json` links to an org; a task is one of its issues (`<projectKey>/<ISSUE-ID>`).
 * People with access write short plain-text notes on a task; an `@login` resolves at post time to a principal key
 * (`operator` or `member:<userId>`, D-2, D-4). This module is the one door for everything that reads or changes that:
 *
 * - `projectActivity` is the visible-events projection of one task for one viewer: its notes (newest 200, oldest
 *   first), the viewer's subscription and the opted-in peers who have the task open.
 * - `postNote` stores one note per (author, clientNoteId) and fans it out in one `updateTeamSocial` transaction
 *   (D-5): one notification per note and recipient (mentions plus followers, minus the author). A recipient whose
 *   social status is `inactive` gets none and loses its follow, pin and snooze of the task (D-8). An awaited
 *   `team.note` intent line comes first and an outcome line last (D-15); a note body never reaches the audit log.
 * - `updateSubscription`, `readInbox`, `markNotificationsRead` and `setPresenceOptIn` are one principal's personal
 *   state. Inbox previews are re-authorized at read time (D-6): a teammate sees a row's project, issue, author and
 *   text only while its social status there is `active`.
 * - `publishPresence` records a heartbeat in the in-memory registry (`team-presence.ts`) and returns the peers the
 *   caller may see. Presence is reciprocal (D-9): a principal that has not opted in is never published and sees
 *   nobody.
 *
 * Social status (Glossary): the host operator is `active`; a teammate is `inactive` with no live member credential
 * or when a fresh membership snapshot shows the project unlinked or the teammate's role null, `unknown` when a
 * credential is live but the org's snapshot is stale, else `active` (any role, viewer included).
 *
 * Authorization of the request itself (`authorizeWorkspace`) is the route's job; this module re-checks only what a
 * route cannot: the issue belongs to the project, the project is shared, and the store files can be read.
 *
 * Failure rules (D-13, NFR-4): a peer dashboard process answers every function with `503 team-primary-only` and
 * writes nothing; a corrupt or unreadable store answers `503 social-unavailable` and writes nothing; an unwritable
 * intent audit line answers `503 audit-unavailable` and stores nothing.
 *
 * Notes are for people (D-11, FR-4): this module imports no route module and no agent door, and nothing it does
 * starts, wakes or messages an agent. Every door is injectable through `FactorySocialDeps`.
 */
import { randomUUID } from 'node:crypto';

import { listActiveRecordsOfKind } from '../../../lib/access-tokens.js';
import { readAccount } from '../../../lib/account/store.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { appendTeamAudit, type TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { readTeamLinks, type TeamLink } from '../../../lib/teams/team-links.js';
import {
  appendTeamNote,
  emptyPrincipalState,
  findTeamNote,
  MAX_NOTIFICATIONS_PER_PRINCIPAL,
  MAX_PINS_PER_PRINCIPAL,
  NOTE_MAX_CHARS,
  readTaskNotes,
  readTeamSocial,
  taskKey,
  teamNotesPath,
  teamSocialPath,
  updateTeamSocial,
  type PrincipalSocialState,
  type SocialPrincipalKey,
  type TeamNote,
  type TeamNotification,
  type TeamSocialFile,
} from '../../../lib/teams/team-social.js';
import type { Principal } from '../team-access.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { teamMembership, type TeamMembership } from './team-membership.js';
import { teamPresence, type TeamPresence } from './team-presence.js';

export type SocialStatus = 'active' | 'unknown' | 'inactive';
export type SocialReply = { status: number; body: Record<string, unknown> };

export const PREVIEW_CHARS = 160;
export const INBOX_LIMIT = 100;
export const TASK_NOTES_LIMIT = 200;
export const MAX_SNOOZE_MS = 7 * 24 * 60 * 60_000;
export const SNOOZE_SKEW_MS = 5 * 60_000;
export const MENTION_PATTERN = /(^|[^A-Za-z0-9_@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
export const TEAM_SOCIAL_PRIMARY_ONLY_BODY = { error: 'Team notes live on the primary dashboard. Open them there.', code: 'team-primary-only' } as const;

export interface FactorySocialDeps {
  membership(): TeamMembership;
  liveMemberRecords(): Array<{ id: string; memberUserId: string; orgId: string }>;
  readTeamLinks(): Promise<Record<string, TeamLink>>;
  hostLogin(): Promise<string | null>;
  issueProject(issueId: string): string | null;
  /** Tracker cache, open or closed. */
  issueTitle(issueId: string): string | null;
  readTaskNotes: typeof readTaskNotes;
  findTeamNote: typeof findTeamNote;
  appendTeamNote: typeof appendTeamNote;
  readTeamSocial: typeof readTeamSocial;
  updateTeamSocial: typeof updateTeamSocial;
  appendTeamAudit(entry: TeamAuditEntry): Promise<void>;
  presence(): TeamPresence;
  now(): number;
  newId(): string;
  isPeer(): boolean;
}

export type PrincipalView = { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };

export type NoteView = { id: string; author: PrincipalView; body: string; mentions: Array<{ key: SocialPrincipalKey; login: string }>; createdAt: string };

export type SubscriptionView = { following: boolean; pinned: boolean; snoozedUntil: string | null };

export type InboxRow =
  | {
      id: string;
      noteId: string;
      reason: 'mention' | 'follow';
      createdAt: string;
      readAt: string | null;
      hidden: false;
      projectKey: string;
      issueId: string;
      title: string | null;
      author: PrincipalView;
      preview: string;
    }
  | { id: string; reason: 'mention' | 'follow'; createdAt: string; readAt: string | null; hidden: true };

export type PresencePeerView = { principal: PrincipalView; issueIds: string[]; lastSeenAt: string };

export function liveFactorySocialDeps(): FactorySocialDeps {
  return {
    membership: teamMembership,
    liveMemberRecords: () =>
      listActiveRecordsOfKind('member').flatMap((record) =>
        record.memberUserId && record.orgId ? [{ id: record.id, memberUserId: record.memberUserId, orgId: record.orgId }] : [],
      ),
    readTeamLinks,
    hostLogin: async () => {
      try {
        return (await readAccount())?.githubLogin ?? null;
      } catch {
        return null;
      }
    },
    issueProject: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
    issueTitle: (issueId) => {
      const upper = issueId.toUpperCase();
      const issues = getSharedIssueService().getIssues({ includeCompleted: true }) as Array<{ identifier?: unknown; title?: unknown }>;
      const issue = issues.find((candidate) => typeof candidate.identifier === 'string' && candidate.identifier.toUpperCase() === upper);
      return typeof issue?.title === 'string' ? issue.title : null;
    },
    readTaskNotes,
    findTeamNote,
    appendTeamNote,
    readTeamSocial,
    updateTeamSocial,
    appendTeamAudit,
    presence: teamPresence,
    now: () => Date.now(),
    newId: () => randomUUID(),
    isPeer: () => isPeerDashboardProcess(),
  };
}

/** Nothing here is process-local (presence lives in `team-presence.ts`); kept for the test contract. */
export function _resetFactorySocialForTests(): void {}

function logError(what: string, error: unknown): void {
  console.error(`[factory-social] ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Identity and status
// ---------------------------------------------------------------------------------------------------------------

export function principalKeyOf(principal: Principal): SocialPrincipalKey {
  return principal.kind === 'member' ? `member:${principal.userId}` : 'operator';
}

function userIdOf(key: SocialPrincipalKey): string | null {
  return key === 'operator' ? null : key.slice('member:'.length);
}

/** Synchronous: the membership snapshot carries each org's links, so no team-links read is needed. */
export function socialStatus(key: SocialPrincipalKey, projectKey: string, deps: FactorySocialDeps): SocialStatus {
  const userId = userIdOf(key);
  if (userId === null) return 'active';
  const records = deps.liveMemberRecords().filter((record) => record.memberUserId === userId);
  if (records.length === 0) return 'inactive';
  let unknown = false;
  for (const record of records) {
    const access = deps.membership().effectiveRole(record.orgId, userId, projectKey);
    if (!access.fresh) {
      unknown = true;
      continue;
    }
    if (access.linked && access.role !== null) return 'active';
  }
  return unknown ? 'unknown' : 'inactive';
}

interface Context {
  links: Record<string, TeamLink>;
  hostLogin: string | null;
}

async function loadContext(deps: FactorySocialDeps): Promise<Context> {
  const [links, hostLogin] = await Promise.all([deps.readTeamLinks(), deps.hostLogin()]);
  return { links, hostLogin };
}

/** D-2: the snapshot's login, else the login stored with the note, else the raw user id. */
function memberLogin(userId: string, ctx: Context, deps: FactorySocialDeps, stored?: string | null): string {
  const orgIds = new Set([...Object.values(ctx.links).map((link) => link.orgId), ...deps.liveMemberRecords().filter((record) => record.memberUserId === userId).map((record) => record.orgId)]);
  for (const orgId of orgIds) {
    const login = deps.membership().loginOf(orgId, userId);
    if (login) return login;
  }
  return stored || userId;
}

function principalView(key: SocialPrincipalKey, ctx: Context, deps: FactorySocialDeps, stored?: string | null): PrincipalView {
  const userId = userIdOf(key);
  return userId === null ? { kind: 'operator', login: ctx.hostLogin } : { kind: 'member', userId, login: memberLogin(userId, ctx, deps, stored) };
}

function viewerView(viewer: Principal, ctx: Context): PrincipalView {
  return viewer.kind === 'member' ? { kind: 'member', userId: viewer.userId, login: viewer.login } : { kind: 'operator', login: ctx.hostLogin };
}

function mentionLogin(key: SocialPrincipalKey, ctx: Context, deps: FactorySocialDeps): string {
  const view = principalView(key, ctx, deps);
  return view.login ?? 'host';
}

/** Mentionable principals of the project by lower-cased login: the signed-in host and every active teammate of its org. */
function mentionables(projectKey: string, ctx: Context, deps: FactorySocialDeps): Map<string, SocialPrincipalKey> {
  const byLogin = new Map<string, SocialPrincipalKey>();
  if (ctx.hostLogin) byLogin.set(ctx.hostLogin.toLowerCase(), 'operator');
  const orgId = ctx.links[projectKey]?.orgId;
  if (!orgId) return byLogin;
  for (const record of deps.liveMemberRecords()) {
    if (record.orgId !== orgId) continue;
    const key: SocialPrincipalKey = `member:${record.memberUserId}`;
    const login = deps.membership().loginOf(orgId, record.memberUserId);
    if (!login || socialStatus(key, projectKey, deps) !== 'active') continue;
    if (!byLogin.has(login.toLowerCase())) byLogin.set(login.toLowerCase(), key);
  }
  return byLogin;
}

/** D-4: every `@login` that names a mentionable principal, as principal keys, de-duplicated, in first-seen order. */
function resolveMentions(body: string, projectKey: string, ctx: Context, deps: FactorySocialDeps): SocialPrincipalKey[] {
  const known = mentionables(projectKey, ctx, deps);
  const mentions: SocialPrincipalKey[] = [];
  // matchAll copies the pattern, so the shared global regex keeps no lastIndex between calls.
  for (const match of body.matchAll(MENTION_PATTERN)) {
    const key = known.get((match[2] ?? '').toLowerCase());
    if (key && !mentions.includes(key)) mentions.push(key);
  }
  return mentions;
}

// ---------------------------------------------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------------------------------------------

function primaryOnly(): SocialReply {
  return { status: 503, body: { ...TEAM_SOCIAL_PRIMARY_ONLY_BODY } };
}

function socialUnavailable(path: string, extra: Record<string, unknown> = {}): SocialReply {
  return {
    status: 503,
    body: { error: `Team notes cannot be read (${path}). Move the file aside to reset follows, pins, snoozes and notifications.`, code: 'social-unavailable', ...extra },
  };
}

function notesUnavailable(extra: Record<string, unknown> = {}): SocialReply {
  return { status: 503, body: { error: `Team notes cannot be read or written (${teamNotesPath()}).`, code: 'social-unavailable', ...extra } };
}

function teamUnavailable(): SocialReply {
  return { status: 503, body: { error: 'team-unavailable', code: 'team-unavailable' } };
}

function issueNotInProject(): SocialReply {
  return { status: 404, body: { error: 'This issue is not in this project.', code: 'issue-not-in-project' } };
}

function notShared(actor: Principal): SocialReply {
  return actor.kind === 'operator' ? { status: 404, body: { error: 'project-not-shared' } } : { status: 403, body: { error: 'team-forbidden', reason: 'not-shared' } };
}

function badRequest(error: string): SocialReply {
  return { status: 400, body: { error } };
}

/**
 * D-12: the issue belongs to the project and the project is shared. Writes nothing.
 * Resolves with the context, or with the refusal.
 */
async function sharedTask(actor: Principal, projectKey: string, issueId: string | null, deps: FactorySocialDeps): Promise<{ ctx: Context } | { refused: SocialReply }> {
  if (issueId !== null && deps.issueProject(issueId) !== projectKey) return { refused: issueNotInProject() };
  let ctx: Context;
  try {
    ctx = await loadContext(deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return { refused: teamUnavailable() };
  }
  if (ctx.links[projectKey] === undefined) return { refused: notShared(actor) };
  return { ctx };
}

// ---------------------------------------------------------------------------------------------------------------
// Social state helpers
// ---------------------------------------------------------------------------------------------------------------

function stateOf(file: TeamSocialFile, key: SocialPrincipalKey): PrincipalSocialState {
  const state = file.principals[key];
  if (!state) return emptyPrincipalState();
  return { presenceOptIn: state.presenceOptIn, follows: { ...state.follows }, pins: { ...state.pins }, snoozes: { ...state.snoozes }, notifications: state.notifications.map((entry) => ({ ...entry })) };
}

function isSnoozed(state: PrincipalSocialState, key: string, nowMs: number): boolean {
  const until = state.snoozes[key];
  return until !== undefined && Date.parse(until) > nowMs;
}

/** D-7: an expired snooze is removed on the principal's next write. */
function dropExpiredSnoozes(state: PrincipalSocialState, nowMs: number): void {
  for (const [key, until] of Object.entries(state.snoozes)) if (!(Date.parse(until) > nowMs)) delete state.snoozes[key];
}

function withState(file: TeamSocialFile, key: SocialPrincipalKey, state: PrincipalSocialState): TeamSocialFile {
  return { v: 1, principals: { ...file.principals, [key]: state } };
}

function subscriptionOf(state: PrincipalSocialState, key: string, nowMs: number): SubscriptionView {
  return {
    following: state.follows[key] !== undefined,
    pinned: state.pins[key] !== undefined,
    snoozedUntil: isSnoozed(state, key, nowMs) ? state.snoozes[key]! : null,
  };
}

function splitTaskKey(key: string): { projectKey: string; issueId: string } | null {
  const at = key.lastIndexOf('/');
  if (at <= 0 || at === key.length - 1) return null;
  return { projectKey: key.slice(0, at), issueId: key.slice(at + 1) };
}

/** Unread, not snoozed, within the project filter. */
function unreadCount(state: PrincipalSocialState, projectKey: string | null, nowMs: number): number {
  return state.notifications.filter(
    (entry) => entry.readAt === null && (projectKey === null || entry.projectKey === projectKey) && !isSnoozed(state, taskKey(entry.projectKey, entry.issueId), nowMs),
  ).length;
}

function noteView(note: TeamNote, ctx: Context, deps: FactorySocialDeps): NoteView {
  return {
    id: note.id,
    author: principalView(note.author, ctx, deps, note.authorLogin),
    body: note.body,
    mentions: note.mentions.map((key) => ({ key, login: mentionLogin(key, ctx, deps) })),
    createdAt: note.createdAt,
  };
}

function previewOf(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat;
}

/** D-9, D-10: the fresh peers the viewer may see; entries of principals no longer opted in or active are deleted. */
function visiblePeers(viewerKey: SocialPrincipalKey, projectKey: string, social: TeamSocialFile, ctx: Context, deps: FactorySocialDeps): PresencePeerView[] {
  const presence = deps.presence();
  const peers: PresencePeerView[] = [];
  for (const peer of presence.peers(projectKey, deps.now(), viewerKey)) {
    if (social.principals[peer.key]?.presenceOptIn !== true || socialStatus(peer.key, projectKey, deps) !== 'active') {
      presence.clearPrincipal(peer.key);
      continue;
    }
    peers.push({ principal: principalView(peer.key, ctx, deps, peer.login), issueIds: peer.issueIds, lastSeenAt: new Date(peer.lastSeenMs).toISOString() });
  }
  return peers;
}

// ---------------------------------------------------------------------------------------------------------------
// projectActivity: one task's notes for one viewer
// ---------------------------------------------------------------------------------------------------------------

/** The task's visible events for one viewer (GET …/notes). */
export async function projectActivity(viewer: Principal, scope: { projectKey: string; issueId: string }, deps: FactorySocialDeps): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  const issueId = scope.issueId.toUpperCase();
  const shared = await sharedTask(viewer, scope.projectKey, issueId, deps);
  if ('refused' in shared) return shared.refused;
  const { ctx } = shared;

  let notes: TeamNote[];
  try {
    notes = await deps.readTaskNotes(scope.projectKey, issueId);
  } catch (error) {
    logError('cannot read team notes', error);
    return notesUnavailable();
  }
  let social: TeamSocialFile;
  try {
    social = await deps.readTeamSocial();
  } catch (error) {
    logError('cannot read team social state', error);
    return socialUnavailable(teamSocialPath());
  }

  const viewerKey = principalKeyOf(viewer);
  const state = stateOf(social, viewerKey);
  const key = taskKey(scope.projectKey, issueId);
  let canPost = true;
  if (viewer.kind === 'member') {
    const access = deps.membership().effectiveRole(viewer.orgId, viewer.userId, scope.projectKey);
    canPost = access.fresh && access.linked && (access.role === 'editor' || access.role === 'owner');
  }
  const viewers = state.presenceOptIn
    ? visiblePeers(viewerKey, scope.projectKey, social, ctx, deps)
        .filter((peer) => peer.issueIds.includes(issueId))
        .map((peer) => ({ principal: peer.principal, lastSeenAt: peer.lastSeenAt }))
    : [];

  return {
    status: 200,
    body: {
      projectKey: scope.projectKey,
      issueId,
      title: deps.issueTitle(issueId),
      principal: viewerView(viewer, ctx),
      canPost,
      notes: notes.slice(-TASK_NOTES_LIMIT).map((note) => noteView(note, ctx, deps)),
      subscription: subscriptionOf(state, key, deps.now()),
      viewers,
      presenceOptIn: state.presenceOptIn,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// postNote: store, fan out, audit
// ---------------------------------------------------------------------------------------------------------------

function noteAudit(actor: Principal, task: { projectKey: string; issueId: string }, extra: Partial<TeamAuditEntry> & Pick<TeamAuditEntry, 'outcome'>): TeamAuditEntry {
  return {
    actor: actor.kind === 'member' ? { kind: 'member', userId: actor.userId, login: actor.login } : { kind: 'operator' },
    action: 'team.note',
    projectKey: task.projectKey,
    issueId: task.issueId,
    ...(actor.kind === 'member' ? { tokenId: actor.tokenId } : {}),
    ...extra,
  };
}

/** Awaited, so lines land in order; a failed outcome write is logged (the note is already stored). */
async function appendLogged(entry: TeamAuditEntry, deps: FactorySocialDeps): Promise<void> {
  await deps.appendTeamAudit(entry).catch((error: unknown) => logError('team audit write failed', error));
}

/**
 * D-5, D-8: one notification per (note, recipient), recipients = mentions ∪ followers − author. An `inactive`
 * recipient gets none and loses its follow, pin and snooze of the task. Returns the next file (null when nothing
 * changed) and how many notifications were created.
 */
function fanOut(current: TeamSocialFile, note: TeamNote, deps: FactorySocialDeps): { next: TeamSocialFile | null; result: number } {
  const key = taskKey(note.projectKey, note.issueId);
  const recipients: SocialPrincipalKey[] = [];
  for (const mention of note.mentions) if (!recipients.includes(mention)) recipients.push(mention);
  for (const [principal, state] of Object.entries(current.principals)) {
    const follower = principal as SocialPrincipalKey;
    if (state.follows[key] !== undefined && !recipients.includes(follower)) recipients.push(follower);
  }
  const createdAt = new Date(deps.now()).toISOString();
  const principals = { ...current.principals };
  let changed = false;
  let notified = 0;
  for (const recipient of recipients) {
    if (recipient === note.author) continue;
    const status = socialStatus(recipient, note.projectKey, deps);
    const stored = current.principals[recipient];
    if (status === 'inactive') {
      if (stored && (stored.follows[key] !== undefined || stored.pins[key] !== undefined || stored.snoozes[key] !== undefined)) {
        const state = stateOf(current, recipient);
        delete state.follows[key];
        delete state.pins[key];
        delete state.snoozes[key];
        principals[recipient] = state;
        changed = true;
      }
      continue;
    }
    if (stored?.notifications.some((entry) => entry.noteId === note.id)) continue;
    const state = stateOf(current, recipient);
    const notification: TeamNotification = {
      id: deps.newId(),
      noteId: note.id,
      projectKey: note.projectKey,
      issueId: note.issueId,
      reason: note.mentions.includes(recipient) ? 'mention' : 'follow',
      createdAt,
      readAt: null,
    };
    state.notifications = [...state.notifications, notification].slice(-MAX_NOTIFICATIONS_PER_PRINCIPAL);
    principals[recipient] = state;
    changed = true;
    notified += 1;
  }
  return { next: changed ? { v: 1, principals } : null, result: notified };
}

export async function postNote(
  actor: Principal,
  task: { projectKey: string; issueId: string },
  input: { clientNoteId: string; body: string; method: string; requestPath: string },
  deps: FactorySocialDeps,
): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  const issueId = task.issueId.toUpperCase();
  const body = input.body.trim();
  if (body.length === 0 || body.length > NOTE_MAX_CHARS) return badRequest(`A note needs 1 to ${NOTE_MAX_CHARS} characters.`);
  if (input.clientNoteId === '') return badRequest('clientNoteId is required.');
  // Step 1: the issue belongs to the project and the project is shared (a refusal writes nothing).
  const shared = await sharedTask(actor, task.projectKey, issueId, deps);
  if ('refused' in shared) return shared.refused;
  const { ctx } = shared;
  const where = { projectKey: task.projectKey, issueId };

  // Step 3: the awaited intent line.
  const intent = noteAudit(actor, where, { method: input.method, path: input.requestPath, requestId: deps.newId(), outcome: 'pending' });
  const written = await deps.appendTeamAudit(intent).then(
    () => true,
    (error: unknown) => {
      logError('team audit write failed', error);
      return false;
    },
  );
  if (!written) return { status: 503, body: { error: 'The team audit log cannot be written.', code: 'audit-unavailable' } };

  // Step 4: resolve mentions and store the note (or find the one an earlier try stored).
  const author = principalKeyOf(actor);
  let stored: { note: TeamNote; duplicate: boolean };
  try {
    stored = await deps.appendTeamNote({
      id: deps.newId(),
      clientNoteId: input.clientNoteId,
      projectKey: task.projectKey,
      issueId,
      author,
      authorLogin: actor.kind === 'member' ? actor.login : ctx.hostLogin,
      body,
      mentions: resolveMentions(body, task.projectKey, ctx, deps),
      createdAt: new Date(deps.now()).toISOString(),
    });
  } catch (error) {
    logError('cannot store the team note', error);
    const reply = notesUnavailable();
    await appendLogged({ ...intent, outcome: 'failed', status: reply.status, reason: 'social-unavailable' }, deps);
    return reply;
  }
  const { note, duplicate } = stored;
  // A clientNoteId names one draft on one task. Reused on another task, it never re-runs that task's fan-out.
  if (duplicate && (note.projectKey !== task.projectKey || note.issueId !== issueId)) {
    const reply: SocialReply = { status: 409, body: { error: 'This note id was already used on another task. Write the note again.', code: 'client-note-id-reused' } };
    await appendLogged({ ...intent, outcome: 'denied', status: reply.status, reason: 'client-note-id-reused' }, deps);
    return reply;
  }

  // Step 5: fan out the stored note (a duplicate keeps its body and mentions).
  let notified: number;
  try {
    notified = await deps.updateTeamSocial((current) => fanOut(current, note, deps));
  } catch (error) {
    logError('team note fan-out failed', error);
    const reply = socialUnavailable(teamSocialPath(), { noteId: note.id });
    await appendLogged({ ...intent, outcome: 'failed', status: reply.status, reason: 'social-unavailable', noteId: note.id }, deps);
    return reply;
  }

  // Step 6: the outcome line.
  const status = duplicate ? 200 : 201;
  await appendLogged({ ...intent, outcome: 'allowed', status, noteId: note.id, ...(duplicate ? { reason: 'duplicate' } : {}) }, deps);
  return { status, body: { note: noteView(note, ctx, deps), notified, duplicate } };
}

// ---------------------------------------------------------------------------------------------------------------
// Personal state: subscription, inbox, marks, preferences
// ---------------------------------------------------------------------------------------------------------------

type SubscriptionOutcome = { kind: 'ok'; subscription: SubscriptionView } | { kind: 'pin-limit' };

/** D-7: follow, pin and snooze of one task for the caller. Personal preferences: not audited. */
export async function updateSubscription(
  actor: Principal,
  task: { projectKey: string; issueId: string },
  input: { follow?: boolean; pin?: boolean; snoozeUntil?: string | null },
  deps: FactorySocialDeps,
): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  if (input.follow === undefined && input.pin === undefined && input.snoozeUntil === undefined) return badRequest('Send follow, pin or snoozeUntil.');
  const nowMs = deps.now();
  let snoozeUntil: string | null | undefined = input.snoozeUntil;
  if (typeof snoozeUntil === 'string') {
    const untilMs = Date.parse(snoozeUntil);
    if (Number.isNaN(untilMs) || untilMs <= nowMs || untilMs > nowMs + MAX_SNOOZE_MS + SNOOZE_SKEW_MS) return badRequest('snoozeUntil must be a time in the next 7 days.');
    snoozeUntil = new Date(untilMs).toISOString();
  }
  const issueId = task.issueId.toUpperCase();
  const shared = await sharedTask(actor, task.projectKey, issueId, deps);
  if ('refused' in shared) return shared.refused;

  const principal = principalKeyOf(actor);
  const key = taskKey(task.projectKey, issueId);
  let outcome: SubscriptionOutcome;
  try {
    outcome = await deps.updateTeamSocial<SubscriptionOutcome>((current) => {
      const before = current.principals[principal];
      const state = stateOf(current, principal);
      dropExpiredSnoozes(state, nowMs);
      const at = new Date(nowMs).toISOString();
      if (input.follow === true) state.follows[key] ??= at;
      if (input.follow === false) delete state.follows[key];
      if (input.pin === true && state.pins[key] === undefined) {
        if (Object.keys(state.pins).length >= MAX_PINS_PER_PRINCIPAL) return { next: null, result: { kind: 'pin-limit' } };
        state.pins[key] = at;
      }
      if (input.pin === false) delete state.pins[key];
      if (typeof snoozeUntil === 'string') state.snoozes[key] = snoozeUntil;
      if (snoozeUntil === null) delete state.snoozes[key];
      const result: SubscriptionOutcome = { kind: 'ok', subscription: subscriptionOf(state, key, nowMs) };
      const unchanged = JSON.stringify(before ?? emptyPrincipalState()) === JSON.stringify(state);
      return { next: unchanged ? null : withState(current, principal, state), result };
    });
  } catch (error) {
    logError('cannot update a team subscription', error);
    return socialUnavailable(teamSocialPath());
  }
  if (outcome.kind === 'pin-limit') return { status: 409, body: { error: `You can pin up to ${MAX_PINS_PER_PRINCIPAL} tasks. Unpin one first.`, code: 'pin-limit' } };
  return { status: 200, body: { subscription: outcome.subscription } };
}

/** D-6: one principal's notifications, pins and snoozes, re-authorized at read time. Reads never write. */
export async function readInbox(viewer: Principal, opts: { projectKey: string | null }, deps: FactorySocialDeps): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  let social: TeamSocialFile;
  try {
    social = await deps.readTeamSocial();
  } catch (error) {
    logError('cannot read team social state', error);
    return socialUnavailable(teamSocialPath());
  }
  let ctx: Context;
  try {
    ctx = await loadContext(deps);
  } catch (error) {
    logError('cannot read the team links', error);
    return teamUnavailable();
  }
  const viewerKey = principalKeyOf(viewer);
  const state = stateOf(social, viewerKey);
  const nowMs = deps.now();
  const readableCache = new Map<string, boolean>();
  const readable = (projectKey: string): boolean => {
    if (viewer.kind === 'operator') return true;
    let answer = readableCache.get(projectKey);
    if (answer === undefined) {
      answer = socialStatus(viewerKey, projectKey, deps) === 'active';
      readableCache.set(projectKey, answer);
    }
    return answer;
  };
  const inFilter = (projectKey: string) => opts.projectKey === null || projectKey === opts.projectKey;

  const listed = state.notifications
    .filter((entry) => inFilter(entry.projectKey) && !isSnoozed(state, taskKey(entry.projectKey, entry.issueId), nowMs))
    .reverse()
    .slice(0, INBOX_LIMIT);
  const notifications: InboxRow[] = [];
  try {
    for (const entry of listed) {
      const note = readable(entry.projectKey) ? await deps.findTeamNote(entry.noteId) : null;
      if (note === null) {
        notifications.push({ id: entry.id, reason: entry.reason, createdAt: entry.createdAt, readAt: entry.readAt, hidden: true });
        continue;
      }
      notifications.push({
        id: entry.id,
        noteId: entry.noteId,
        reason: entry.reason,
        createdAt: entry.createdAt,
        readAt: entry.readAt,
        hidden: false,
        projectKey: entry.projectKey,
        issueId: entry.issueId,
        title: deps.issueTitle(entry.issueId),
        author: principalView(note.author, ctx, deps, note.authorLogin),
        preview: previewOf(note.body),
      });
    }
  } catch (error) {
    logError('cannot read team notes', error);
    return notesUnavailable();
  }

  const pinned = Object.entries(state.pins)
    .flatMap(([key, pinnedAt]) => {
      const task = splitTaskKey(key);
      return task && inFilter(task.projectKey) && readable(task.projectKey) ? [{ ...task, title: deps.issueTitle(task.issueId), pinnedAt }] : [];
    })
    .sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt));
  const snoozed = Object.entries(state.snoozes).flatMap(([key, until]) => {
    const task = splitTaskKey(key);
    return task && inFilter(task.projectKey) && readable(task.projectKey) && Date.parse(until) > nowMs ? [{ ...task, until }] : [];
  });

  return {
    status: 200,
    body: {
      principal: viewerView(viewer, ctx),
      presenceOptIn: state.presenceOptIn,
      unread: unreadCount(state, opts.projectKey, nowMs),
      notifications,
      pinned,
      snoozed,
    },
  };
}

/**
 * Marks the named notifications, or every one (of one project when `projectKey` is set), read. Answers the new
 * unread count with the same filter `readInbox` would use: the project for `{ all, projectKey }`, else every project.
 */
export async function markNotificationsRead(viewer: Principal, input: { ids: string[] } | { all: true; projectKey: string | null }, deps: FactorySocialDeps): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  const principal = principalKeyOf(viewer);
  const nowMs = deps.now();
  const filter = 'all' in input ? input.projectKey : null;
  const ids = 'ids' in input ? new Set(input.ids) : null;
  let unread: number;
  try {
    unread = await deps.updateTeamSocial((current) => {
      if (!current.principals[principal]) return { next: null, result: 0 };
      const state = stateOf(current, principal);
      let changed = false;
      const at = new Date(nowMs).toISOString();
      for (const entry of state.notifications) {
        if (entry.readAt !== null) continue;
        const selected = ids ? ids.has(entry.id) : filter === null || entry.projectKey === filter;
        if (!selected) continue;
        entry.readAt = at;
        changed = true;
      }
      const snoozeCount = Object.keys(state.snoozes).length;
      dropExpiredSnoozes(state, nowMs);
      if (Object.keys(state.snoozes).length !== snoozeCount) changed = true;
      return { next: changed ? withState(current, principal, state) : null, result: unreadCount(state, filter, nowMs) };
    });
  } catch (error) {
    logError('cannot mark team notifications read', error);
    return socialUnavailable(teamSocialPath());
  }
  return { status: 200, body: { unread } };
}

/** D-9: the presence opt-in. Turning it off deletes the principal's presence at once. */
export async function setPresenceOptIn(viewer: Principal, optIn: boolean, deps: FactorySocialDeps): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  const principal = principalKeyOf(viewer);
  const nowMs = deps.now();
  try {
    await deps.updateTeamSocial((current) => {
      const before = current.principals[principal];
      const state = stateOf(current, principal);
      state.presenceOptIn = optIn;
      dropExpiredSnoozes(state, nowMs);
      const unchanged = JSON.stringify(before ?? emptyPrincipalState()) === JSON.stringify(state);
      return { next: unchanged ? null : withState(current, principal, state), result: undefined };
    });
  } catch (error) {
    logError('cannot update the presence opt-in', error);
    return socialUnavailable(teamSocialPath());
  }
  if (!optIn) deps.presence().clearPrincipal(principal);
  return { status: 200, body: { presenceOptIn: optIn } };
}

// ---------------------------------------------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------------------------------------------

/** D-9, D-10: one heartbeat (`here`) or leave (`gone`), answered with the peers the caller may see. */
export async function publishPresence(viewer: Principal, projectKey: string, input: { state: 'here' | 'gone'; issueId: string | null }, deps: FactorySocialDeps): Promise<SocialReply> {
  if (deps.isPeer()) return primaryOnly();
  const issueId = input.issueId === null ? null : input.issueId.toUpperCase();
  const shared = await sharedTask(viewer, projectKey, issueId, deps);
  if ('refused' in shared) return shared.refused;
  const { ctx } = shared;
  let social: TeamSocialFile;
  try {
    social = await deps.readTeamSocial();
  } catch (error) {
    logError('cannot read team social state', error);
    return socialUnavailable(teamSocialPath());
  }
  const principal = principalKeyOf(viewer);
  const presence = deps.presence();
  if (social.principals[principal]?.presenceOptIn !== true) {
    presence.clearPrincipal(principal);
    return { status: 200, body: { published: false, reason: 'opted-out', peers: [] } };
  }
  if (input.state === 'here') presence.here(principal, viewer.kind === 'member' ? viewer.login : ctx.hostLogin, projectKey, issueId, deps.now());
  else presence.gone(principal, projectKey, issueId);
  return { status: 200, body: { published: input.state === 'here', peers: visiblePeers(principal, projectKey, social, ctx, deps) } };
}
