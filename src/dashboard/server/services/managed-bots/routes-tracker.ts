/**
 * PAN-8194 WI-2: takes a request on a GitHub issue, pull request or review discussion, or on a Linear issue, to one named bot.
 * See docs/managed-bots/routes.md. `routes-thread.ts` decides which bot it is and whether this person may ask it.
 *
 * GitHub comes here before `factory-github.ts`, and only what names a bot stays: every other mention and assignment goes on as
 * before, also on an issue that a bot was asked about, so it keeps its agent. Nothing is asked of GitHub before a bot is named. In
 * this order:
 *
 * 1. The webhook route checked the signature. A bot, the App itself and a comment of Overdeck ask for nothing.
 * 2. The writer's own words mention the App and then name the bot. Quotations, code and hidden comments count for nothing, so a
 *    quoted command does nothing. An assignment names its bot with the label `bot:<name>`.
 * 3. GitHub says that this installation covers the repository, and that the writer can write in it now. Without that nobody is
 *    answered. Without an answer from GitHub the delivery fails, and "Redeliver" runs it again.
 * 4. The approval gate (PAN-7892) lets the owner through; everybody else waits in "To approve".
 * 5. The request is stored before the delivery is done. One event counts once for a bot. An assignment adds nothing while the bot
 *    works on the issue already, whoever asked.
 *
 * All requests of a person on one issue or pull request are in one chat. A request on a pull request has the commit that was
 * reviewed, or the newest one of that time (`head`), read before the request waits in "To approve": `revisionOf` tells of checks only while that commit is the newest one, and `turnsOfCheck` drops a check of another.
 *
 * Linear comes from its own handler (`factory-linearStart.ts`) through `linearBot`. Its people are those of the connection.
 */
import { githubOwnWords, githubRequest, type MessageTarget, readManagedBotAddress } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../../lib/config-yaml.js';
import { loadGitHubAppConfig, resolveAppBotLogin } from '../../../../lib/github-app.js';
import { resolveRepoInstallationId } from '../../../../lib/github-app-installations.js';
import { type GitHubTextSource, type GitHubRepoPermission, readGitHubPullRequest, readGitHubText, readIssueRequest, repoPermission } from '../../../../lib/github-issue-comments.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { listManagedBotRoutes, listManagedBotRouteTurnsAt, managedBotRouteOfRoom, type ManagedBotRouteTurnRecord } from '../../../../lib/overdeck/managed-bot-route-records.js';
import { isIssueOurs } from '../../../../lib/projects/responsible.js';
import { trackerCommentRef } from '../../../../lib/tracker/foreign-comments.js';
import { buildTrackerTextEnvelope } from '../../../../lib/tracker/untrusted-text.js';
import type { WebhookPayload } from '../../../../lib/webhook-handlers.js';
import { type ApprovalGate, approvalGate, type GateDoor, isPassed, NO_MODEL, type RunResult, type WrittenMessage } from '../approval-gate.js';
import { type ChatReactions, chatReactions, type ReactionTarget } from '../chat-reactions.js';
import { BOT_ANSWER_RULE, BOT_REQUEST_DATA } from '../chat-request.js';
import { type ChatStatusLines, chatStatusLines, type ChatStatusPost, showGateStatus } from '../chat-status-line.js';
import { githubProjectLookups, gitHubReactionTarget, type GitHubProjectLookups, type GitHubWaiting, mapGitHubIssue } from '../factory-github.js';
import { githubOwner } from '../gate-owners.js';
import { asOutsideRequest } from '../outside-request.js';
import { type GitHubRoom, gitHubRoomKey, gitHubRoomOf, gitHubStatusPost } from './routes-rooms.js';
import { changedSinceCard, currentManagedBotRoutes, type LinearBotRequest, type ManagedBotRouteMatch, type ManagedBotRouteMessage, type ManagedBotRoutePort, type ManagedBotRouteRefusal, type ManagedBotRouteRevision, type ManagedBotTrackerPort, setCurrentManagedBotTracker, targetOfManagedBot } from './routes-port.js';

/** The most of a comment that reaches the bot, as for the agent of an issue. */
const REQUEST_MAX_CHARS = 8_000;
const HUNK_MAX_CHARS = 4_000;
const TITLE_MAX_CHARS = 300;

interface Asked {
  readonly room: GitHubRoom;
  readonly isPullRequest: boolean;
  readonly person: { readonly id: string; readonly login: string };
  readonly eventId: string;
  readonly source: GitHubTextSource | { readonly kind: 'assigned'; readonly assignee: string };
  /** Names the bot first. */
  readonly words: string;
  readonly title: string;
  readonly url: string;
  /** The line of the change that a review comment stands on. */
  readonly line: { readonly path: string; readonly line: number | null; readonly hunk: string } | null;
  /** The commit that the request is about: the one that was reviewed, else the newest one when the request came. Null when it is not known. */
  readonly head: string | null;
}

/** A request for a bot as the gate keeps it. */
export interface GitHubBotWaiting extends Asked {
  readonly bot: { readonly id: string; readonly name: string };
}

export interface TrackerManagedBotRoutesDeps {
  readonly bots: () => ManagedBotRoutePort | null;
  /** `<app-slug>[bot]`, or null without an App. */
  readonly botLogin: () => Promise<string | null>;
  readonly appId: () => string | null;
  readonly assignee: () => Promise<string | null>;
  readonly installationOf: (owner: string, repo: string) => Promise<string | null>;
  readonly permissionOf: (owner: string, repo: string, login: string) => Promise<GitHubRepoPermission>;
  readonly readText: typeof readGitHubText;
  readonly readIssue: typeof readIssueRequest;
  readonly readPullRequest: typeof readGitHubPullRequest;
  /** What this computer knows of a pull request without asking; null when it knows nothing. */
  readonly knownPullRequest: (repository: string, number: number) => { readonly head: string | null; readonly checks: 'green' | 'red' | 'pending' | null } | null;
  readonly gate: Pick<ApprovalGate, 'admit'>;
  readonly owner: typeof githubOwner;
  readonly projects: GitHubProjectLookups;
  readonly reactions: Pick<ChatReactions, 'seen' | 'startsWhen'>;
  /** Writes as the App. */
  readonly say: (room: GitHubRoom, text: string) => Promise<void>;
  readonly status: Pick<ChatStatusLines, 'show' | 'clear'>;
  /** How the line that a request waits is posted there and deleted. */
  readonly statusPost: (room: GitHubRoom) => ChatStatusPost;
  /** Something changed in what is shown of these requests. */
  readonly changed: (turnIds: readonly string[]) => void;
  readonly log: (line: string) => void;
}

export interface TrackerManagedBotRoutes extends ManagedBotTrackerPort {
  /** What the gate asks of a request for a bot. */
  readonly door: GateDoor<GitHubBotWaiting>;
}

type Obj = Readonly<Record<string, unknown>>;
const objOf = (value: unknown): Obj => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Obj : {});
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOf = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const COMMIT = /^[0-9a-f]{40}$/;
const commitOf = (value: unknown): string | null => (typeof value === 'string' && COMMIT.test(value) ? value : null);

const BOT_LABEL = /^bot:[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const botLabels = (names: readonly string[]): string => names.map((name) => name.trim()).filter((name) => BOT_LABEL.test(name)).join(' ');

/** What the delivery asks for, or null when it cannot be for a bot. `slug` is the name of the App. */
function askedIn(event: string, body: Obj, slug: string, assignee: string | null): Asked | null {
  const installationId = idOf(objOf(body['installation'])['id']);
  const repository = textOf(objOf(body['repository'])['full_name']).toLowerCase();
  const pull = objOf(body['pull_request']);
  const issue = event.startsWith('pull_request') ? pull : objOf(body['issue']);
  const number = idOf(issue['number']);
  const sender = objOf(body['sender']);
  if (installationId === null || number === null || !/^[^/]+\/[^/]+$/.test(repository) || sender['type'] !== 'User') return null;
  const isPullRequest = event.startsWith('pull_request') || (issue['pull_request'] ?? null) !== null;
  const common = {
    isPullRequest, title: textOf(issue['title']).slice(0, TITLE_MAX_CHARS), url: textOf(issue['html_url']), line: null,
    head: event.startsWith('pull_request') ? commitOf(objOf(pull['head'])['sha']) : null,
  };
  const room: GitHubRoom = { installationId: String(installationId), repository, number, discussion: null };
  const personOf = (user: unknown): Asked['person'] | null => {
    const { id, login } = objOf(user);
    return idOf(id) === null || textOf(login) === '' ? null : { id: String(id), login: textOf(login) };
  };
  const written = (from: Obj, kind: GitHubTextSource['kind'], more: Partial<Asked> = {}): Asked | null => {
    const [id, person, words] = [idOf(from['id']), personOf(from['user']), githubRequest(from['body'], slug)];
    return id === null || person === null || words === null ? null : { ...common, room, person, eventId: `${kind}:${id}`, source: { kind, id, number }, words, ...more };
  };

  const action = body['action'];
  if (event === 'issue_comment' && action === 'created') return written(objOf(body['comment']), 'comment');
  /** A review can be about an older commit than the newest one. */
  const headOf = (from: Obj): string | null => commitOf(from['commit_id']) ?? common.head;
  if (event === 'pull_request_review' && action === 'submitted') return written(objOf(body['review']), 'review', { head: headOf(objOf(body['review'])) });
  if (event === 'pull_request_review_comment' && action === 'created') {
    const comment = objOf(body['comment']);
    const discussion = idOf(comment['in_reply_to_id']) ?? idOf(comment['id']);
    const line = { path: textOf(comment['path']), line: idOf(comment['line']) ?? idOf(comment['original_line']), hunk: textOf(comment['diff_hunk']).slice(-HUNK_MAX_CHARS) };
    return written(comment, 'review-comment', { room: { ...room, discussion }, line, head: headOf(comment) });
  }
  if ((event === 'issues' || event === 'pull_request') && action === 'opened') return written(issue, 'body');
  if (event === 'issues' && action === 'assigned') {
    const login = textOf(objOf(body['assignee'])['login']);
    const labels = botLabels((Array.isArray(issue['labels']) ? issue['labels'] : []).map((label) => textOf(objOf(label)['name'])));
    const person = personOf(sender);
    if (assignee === null || login.toLowerCase() !== assignee.toLowerCase() || labels === '' || person === null) return null;
    return { ...common, room, person, eventId: `assigned:${idOf(issue['id']) ?? number}:${textOf(issue['updated_at'])}`, source: { kind: 'assigned', assignee }, words: `${labels} Take on ${repository}#${number}.` };
  }
  return null;
}

export function trackerManagedBotRoutes(deps: TrackerManagedBotRoutesDeps): TrackerManagedBotRoutes {
  const routesOf = (provider: 'github' | 'linear', installationId: string) => listManagedBotRoutes({ provider, installationId });
  const split = (repository: string): [string, string] => repository.split('/') as [string, string];

  const messageOf = ({ room, person }: Asked, words: string): ManagedBotRouteMessage => ({
    sender: { provider: 'github', installationId: room.installationId, id: person.id, label: person.login },
    place: room.repository, isDirect: false, thread: String(room.number), words, mentioned: [], hasFiles: false, isReply: false, otherwise: 'named',
  });

  const botOf = async (asked: Asked, words: string): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null> => await deps.bots()?.resolve(messageOf(asked, words)) ?? null;

  const issueIdOf = ({ room: { repository, number } }: Asked): string => {
    const mapping = mapGitHubIssue(repository, number, deps.projects);
    return 'issueId' in mapping ? mapping.issueId : `${repository}#${number}`;
  };

  /** Throws without an answer of GitHub. */
  async function mayWrite({ room, person }: Asked): Promise<boolean> {
    const [owner, repo] = split(room.repository);
    if (await deps.installationOf(owner, repo) !== room.installationId) return false;
    const permission = await deps.permissionOf(owner, repo, person.login);
    return permission === 'admin' || permission === 'write';
  }

  const targetOf = (match: ManagedBotRouteMatch): MessageTarget => ({ issueId: null, conversation: null, projects: [], ...targetOfManagedBot(match) });

  const checksLine = (revision: ManagedBotRouteRevision | null): string => {
    switch (revision?.checks) {
      case 'passed': return ' Its checks had passed.';
      case 'failed': return ' At least one of its checks had failed.';
      case 'running': return ' Its checks were not finished.';
      default: return ' Overdeck did not know the state of its checks.';
    }
  };

  function requestText({ room, isPullRequest, title, url, line, source }: Asked, words: string, head: string | null): string {
    const ref = `${room.repository}#${room.number}`;
    const where = `the ${isPullRequest ? 'pull request' : 'issue'} ${ref} on GitHub`;
    const envelope = (kind: string, text: string): string => buildTrackerTextEnvelope({ source: 'github', kind, text });
    return [
      `A person ${source.kind === 'assigned' ? 'gave you' : 'wrote to you on'} ${where} (${url}). The last message of your turn is posted there as your answer, where everybody who can read the repository sees it. Write it for them in Markdown, in no more than about 400 words.`,
      '', BOT_ANSWER_RULE, BOT_REQUEST_DATA,
      ...(head === null ? [] : [
        '', `This is about commit ${head} of the pull request.${checksLine(revisionOf({ subject: ref, head }))} A result for another commit says nothing about this one.`,
        'To put a note on a line of this change, end your answer with a block that starts with ```review-notes and holds a JSON list of { "path", "line", "body" }, at most 10. Overdeck posts them on this commit.',
      ]),
      '', envelope('title', title || ref),
      ...(line === null ? [] : [envelope('line-of-change', `${line.path}${line.line === null ? '' : `, line ${line.line}`}\n${line.hunk}`)]),
      envelope('request', words.slice(0, REQUEST_MAX_CHARS)),
    ].join('\n');
  }

  /** With the commit that a pull request has now. It is not read again later: what waited for the owner is about the commit its writer saw. */
  async function withHead(asked: Asked): Promise<Asked> {
    if (!asked.isPullRequest || asked.head !== null) return asked;
    const pull = await deps.readPullRequest(...split(asked.room.repository), asked.room.number);
    return { ...asked, head: pull?.head ?? null, title: asked.title || (pull?.title ?? '') };
  }

  const reactionOn = ({ room, source }: Asked): ReactionTarget | null => gitHubReactionTarget(room.installationId, room.repository, room.number, source);

  /** Stores the request and gives it to the bot. */
  async function handOn(asked: Asked, match: ManagedBotRouteMatch, words: string, entryId: string | null): Promise<void> {
    const bots = deps.bots()!;
    const { room, head, title } = asked;
    // Nothing is waited for between this look and the store below, so two assignments cannot both pass it.
    if (asked.source.kind === 'assigned' && bots.hasJob(match)) return deps.log(`[github-bot] ${asked.eventId} attached`);
    const text = requestText(asked, words, head);
    const subject = `${room.repository}#${room.number}`;
    const { turnId, replayed } = await bots.accept(match, { eventId: asked.eventId, entryId, roomKey: gitHubRoomKey(room), subject, head, title: `${subject}: ${title}`, text });
    const target = reactionOn(asked);
    if (target !== null) deps.reactions.startsWhen(target, { kind: 'turn', turnId });
    if (replayed) return deps.log(`[github-bot] ${asked.eventId} duplicate`);
    const failed = await bots.deliver(turnId, text, []);
    if (failed !== null) await deps.say(room, failed);
    deps.log(`[github-bot] ${asked.eventId} ${failed === null ? 'asked' : 'not_asked'}`);
  }

  const stopped = async (match: ManagedBotRouteMatch): Promise<string> => (await deps.bots()!.stop(match) ? `${match.botName} stopped.` : `${match.botName} does nothing for you here now.`);

  async function github({ event, payload, verified }: { readonly event: string; readonly payload: WebhookPayload; readonly verified: boolean }): Promise<boolean> {
    const body = objOf(payload);
    const installation = idOf(objOf(body['installation'])['id']);
    if (!verified || installation === null || deps.bots() === null || routesOf('github', String(installation)).length === 0) return false;
    const botLogin = await deps.botLogin();
    if (botLogin === null) return false;
    const viaApp = objOf(objOf(body['comment'] ?? body['review'])['performed_via_github_app'])['id'];
    if (viaApp !== undefined && String(viaApp) === deps.appId()) return false;
    const asked = askedIn(event, body, botLogin.replace(/\[bot\]$/, ''), await deps.assignee());
    if (asked === null) return false;
    // Two homes can have the same repository. The number of a pull request names its project as well as that of an issue.
    const mapping = mapGitHubIssue(asked.room.repository, asked.room.number, deps.projects);
    if (mapping.ok && !isIssueOurs(mapping.issueId)) return false;
    const match = await botOf(asked, asked.words);
    if (match === null) return false;

    await asOutsideRequest(gitHubRoomKey(asked.room), async () => {
      if (!await mayWrite(asked)) return deps.log(`[github-bot] ${asked.eventId} denied`);
      if (match.kind === 'refused') {
        await deps.say(asked.room, match.text);
        return deps.log(`[github-bot] ${asked.eventId} ${match.code}`);
      }
      const waiting: GitHubBotWaiting = { ...(match.isStop ? asked : await withHead(asked)), bot: { id: match.botId, name: match.botName } };
      const admission = await deps.gate.admit({
        door: 'github', eventKey: `github-bot:${asked.room.installationId}:${asked.eventId}:${match.botId}`, payload: waiting,
        writer: { id: asked.person.id, name: asked.person.login }, owner: await deps.owner(), read: async () => (match.isStop ? NO_MODEL : written(waiting, match)),
      });
      const target = reactionOn(asked);
      if (target !== null && (isPassed(admission) || 'waits' in admission)) deps.reactions.seen(target);
      if (!isPassed(admission)) return deps.log(`[github-bot] ${asked.eventId} waits`);
      if (match.isStop) return deps.say(asked.room, await stopped(match));
      // Somebody took the bot away in between: the delivery comes again and is refused then.
      if (admission.by === 'no-model') throw new Error('this request did not pass the approval gate');
      return handOn(waiting, match, waiting.words, admission.entryId ?? null);
    });
    return true;
  }

  const written = (waiting: GitHubBotWaiting, match: ManagedBotRouteMatch): WrittenMessage => {
    const { repository, number } = waiting.room;
    return { target: targetOf(match), place: { key: repository, label: `${repository}#${number}` }, threadKey: gitHubRoomKey(waiting.room), text: waiting.words.slice(0, REQUEST_MAX_CHARS) };
  };

  /** What the owner approved. Everything is asked again: the bot, the access of the writer to it, and the state of GitHub. */
  async function runApproved(waiting: GitHubBotWaiting, text: string, card: MessageTarget, entryId: string | null): Promise<RunResult> {
    if (text.length > REQUEST_MAX_CHARS) return { ok: false, reason: `A GitHub request can have at most ${REQUEST_MAX_CHARS} characters. Shorten it, then approve it.` };
    if (!await mayWrite(waiting)) return { ok: false, reason: 'The writer cannot write in this repository any more.' };
    const match = await botOf(waiting, text);
    if (match?.kind === 'refused') return { ok: true, nothingStarted: match.text };
    const changed = changedSinceCard(card, match);
    if (changed !== null) return { ok: false, reason: changed };
    if (match === null) return { ok: false, reason: 'This message names no bot.' };
    await handOn(waiting, match, text, entryId);
    return { ok: true };
  }

  async function textNow({ room, source, words }: GitHubBotWaiting): Promise<'same' | 'gone' | 'unknown' | { readonly text: string }> {
    const at = split(room.repository);
    if (source.kind === 'assigned') {
      const issue = await deps.readIssue(...at, room.number);
      return issue?.assignees.some((login) => login.toLowerCase() === source.assignee.toLowerCase()) ? 'same' : 'gone';
    }
    const botLogin = await deps.botLogin();
    if (botLogin === null) return 'unknown';
    const text = githubRequest(await deps.readText(...at, source), botLogin.replace(/\[bot\]$/, ''));
    if (text === null) return 'gone';
    return text === words ? 'same' : { text: text.slice(0, REQUEST_MAX_CHARS) };
  }

  const within = <T>({ room }: GitHubBotWaiting, work: () => Promise<T>): Promise<T> => asOutsideRequest(gitHubRoomKey(room), work);
  const door: GateDoor<GitHubBotWaiting> = {
    name: 'github',
    account: () => 'github',
    tell: (waiting, text) => within(waiting, () => deps.say(waiting.room, text)),
    status: (waiting, status, text) => within(waiting, () => {
      const { room, eventId, bot } = waiting;
      // One comment can ask two bots, and each request waits for itself.
      return showGateStatus(deps.status, { provider: 'github', installationId: room.installationId, eventId: `${eventId}:${bot.id}` }, status, text, deps.statusPost(room));
    }),
    allowed: (waiting) => within(waiting, () => mayWrite(waiting)),
    current: (waiting) => within(waiting, () => textNow(waiting)),
    run: (waiting, as, passed) => within(waiting, () => runApproved(waiting, as.text, as.target, passed.entryId ?? null)),
    postAnswer: (waiting, text) => within(waiting, () => deps.say(waiting.room, text)),
    comments: (waiting) => (waiting.source.kind === 'comment' ? [trackerCommentRef('github', issueIdOf(waiting), waiting.source.id)] : []),
  };

  function revisionOf({ subject, head }: Pick<ManagedBotRouteTurnRecord, 'subject' | 'head'>): ManagedBotRouteRevision | null {
    const room = subject === null ? null : gitHubRoomOf('', subject);
    if (room === null || head === null) return null;
    const known = deps.knownPullRequest(room.repository, room.number);
    if (known === null || known.head === null) return { head, isCurrent: null, checks: 'unknown' };
    if (known.head !== head) return { head, isCurrent: false, checks: 'unknown' };
    return { head, isCurrent: true, checks: known.checks === 'green' ? 'passed' : known.checks === 'red' ? 'failed' : known.checks === 'pending' ? 'running' : 'unknown' };
  }

  function checked(event: string, payload: WebhookPayload): void {
    const body = objOf(payload);
    const repository = textOf(objOf(body['repository'])['full_name']).toLowerCase();
    const head = event === 'pull_request' ? commitOf(body['before']) : commitOf(event === 'status' ? body['sha'] : objOf(body[event])['head_sha']);
    if (repository === '' || head === null) return;
    const turns = listManagedBotRouteTurnsAt(`${repository}#`, head);
    if (turns.length > 0) deps.changed(turns.map(({ id }) => id));
  }

  return {
    github,
    door,
    checked,
    revisionOf,
    stopLinear: stopped,

    async linearBot({ installationId, person, issueId, teamKey, sessionId, text, labels, hasWork }) {
      const bots = deps.bots();
      if (bots === null || routesOf('linear', installationId).length === 0) return null;
      // Linear writes a mention as a link to the person or as plain text. Quoted words and code name nobody.
      const own = githubOwnWords(text).replace(/^\s*\[@?[^\]]*\]\(https:\/\/linear\.app\/[^)\s]*\)/, '').trim();
      const fromLabels = readManagedBotAddress(own).named.some(({ isCertain }) => isCertain) ? '' : botLabels(labels);
      return bots.resolve({
        sender: { provider: 'linear', installationId, id: person.id, label: person.name ?? person.id }, place: teamKey, isDirect: false, thread: issueId,
        words: fromLabels === '' ? own : `${fromLabels} ${own || `Take on ${issueId}.`}`, mentioned: [], hasFiles: false, isReply: false, otherwise: hasWork ? 'work' : 'named',
        routeId: managedBotRouteOfRoom({ provider: 'linear', installationId }, sessionId),
      });
    },

    async askLinear(match, { issueId, sessionId, text, labels, url, context, eventId, entryId }) {
      const bots = deps.bots()!;
      // The answer comes in the session that asked first, so this one keeps the line.
      if (text === '' && labels.length > 0 && bots.hasJob(match)) return { body: `${match.botName} works on ${issueId} already.`, ephemeral: false };
      const envelope = (kind: string, words: string): string => buildTrackerTextEnvelope({ source: 'linear', kind, text: words });
      const request = [
        `A person ${text === '' ? 'gave you' : 'wrote to you on'} the issue ${issueId} in Linear${url === null ? '' : ` (${url})`}. The last message of your turn is posted there as your answer, where everybody in the workspace can read it. Write it for them in Markdown, in no more than about 400 words.`,
        '', BOT_ANSWER_RULE, BOT_REQUEST_DATA, '',
        ...(context === null ? [] : [envelope('issue', context.slice(0, 12_000))]),
        envelope('request', text.slice(0, REQUEST_MAX_CHARS) || `Take on ${issueId}.`),
      ].join('\n');
      const { turnId } = await bots.accept(match, { eventId, entryId, roomKey: sessionId, subject: issueId, head: null, title: `${issueId}: ${text.slice(0, 80)}`, text: request });
      const failed = await bots.deliver(turnId, request, []);
      return failed === null ? { body: `${match.botName} works on it. The answer comes here.`, ephemeral: true } : { body: failed, ephemeral: false };
    },
  };
}

export function defaultTrackerManagedBotRoutesDeps(say: TrackerManagedBotRoutesDeps['say'], changed: TrackerManagedBotRoutesDeps['changed']): TrackerManagedBotRoutesDeps {
  return {
    bots: currentManagedBotRoutes,
    botLogin: resolveAppBotLogin,
    appId: () => loadGitHubAppConfig()?.appId ?? null,
    assignee: async () => (await loadConfigNoMigration()).config.integrations.github.assignee,
    installationOf: (owner, repo) => resolveRepoInstallationId(owner, repo),
    permissionOf: repoPermission,
    readText: readGitHubText,
    readIssue: readIssueRequest,
    readPullRequest: readGitHubPullRequest,
    knownPullRequest(repository, number) {
      const known = gitHubLocalState()?.pullRequest(repository, number)?.value;
      return known ? { head: known.headSha, checks: known.checksRead && known.statusUnknown !== true ? known.checks : null } : null;
    },
    gate: approvalGate,
    owner: githubOwner,
    projects: githubProjectLookups,
    reactions: chatReactions,
    say,
    status: chatStatusLines,
    statusPost: gitHubStatusPost,
    changed,
    log: (line) => console.log(line),
  };
}

let current: TrackerManagedBotRoutes | null = null;

/** Null on a peer dashboard, where every request goes where it went before. */
export function setCurrentTrackerManagedBotRoutes(routes: TrackerManagedBotRoutes | null): void {
  current = routes;
  setCurrentManagedBotTracker(routes);
}

/** The door of GitHub at the gate, for both kinds of request. The bots are looked up when it is used, because the gate starts before them. */
export function gitHubDoorWithBots(base: GateDoor<GitHubWaiting>, bots: () => Pick<TrackerManagedBotRoutes, 'door'> | null = () => current): GateDoor<GitHubWaiting | GitHubBotWaiting> {
  const isBot = (payload: GitHubWaiting | GitHubBotWaiting): payload is GitHubBotWaiting => 'bot' in payload;
  const door = (): GateDoor<GitHubBotWaiting> => {
    const found = bots();
    if (found === null) throw new Error('the managed bots are not started on this Overdeck');
    return found.door;
  };
  return {
    name: 'github',
    account: base.account as () => string,
    tell: async (payload, text) => (isBot(payload) ? door().tell(payload, text) : base.tell(payload, text)),
    async status(payload, status, text) {
      if (isBot(payload)) await door().status!(payload, status, text);
      // The run takes its own "waits" line out of the status comment.
      else if (status === 'waits') await base.tell(payload, text);
    },
    allowed: async (payload) => (isBot(payload) ? door().allowed(payload) : base.allowed(payload)),
    current: async (payload) => (isBot(payload) ? door().current(payload) : base.current(payload)),
    run: async (payload, as, passed) => (isBot(payload) ? door().run(payload, as, passed) : base.run(payload, as, passed)),
    async postAnswer(payload, text) {
      // Only a bot's answer is ever held back here: the agent of an issue posts none.
      if (!isBot(payload)) throw new Error('this request has no answer on GitHub');
      await door().postAnswer!(payload, text);
    },
    comments: (payload) => (isBot(payload) ? door().comments!(payload) : base.comments?.(payload) ?? []),
  };
}
