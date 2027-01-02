/**
 * The GitHub delegation intake (PAN-6507 WI-6 and WI-7, FR-1, FR-2, NFR-1).
 *
 * `delegateGitHub` takes one delivery of the local webhook route (`POST /api/webhooks/github`,
 * signed with the operator's own App secret, D-1) and answers with one receipt. It starts work only
 * when every check passes, in this order:
 *
 * 1. The route verified the signature. An unsigned development delivery never starts work.
 * 2. The repository is listed in `integrations.github.repositories`. Nothing before this point uses
 *    the network or writes a file, so a project that did not opt in is untouched (FR-3).
 * 3. The delivery names an installation, the App is configured, and the App did not write the comment.
 * 4. `decodeDelegation` reads a new mention or assignment from the body (D-8 to D-11). Everything
 *    else is ignored without a ledger write.
 * 5. This dashboard is the primary, which owns the ledger and the records.
 * 6. GitHub says this installation covers the repository.
 * 7. GitHub reports `admin` or `write` for the sender now (D-5). Without an answer to 6 or 7 the
 *    request waits and both are asked again for up to `ACCESS_WAIT_MS` (PAN-7796). Then nothing
 *    runs: the request is recorded, the issue's status comment says so, the receipt is
 *    `unavailable` and the ledger key stays free, so GitHub's Redeliver runs it again (D-7).
 * 8. The ledger claims the event, so it runs at most once. A sender without write access is refused
 *    silently (D-6).
 * 9. The approval gate (PAN-7892) lets the owner's request through, and what no model reads. Any other
 *    request waits in "To approve", and a line of the status comment says so. After the owner's yes
 *    `githubDoor` runs it, with the access, the text and the state of the issue read again.
 * 10. The request runs. Steps 6 to 10 are on the record's promise chain, so an assignment and a mention
 *    that arrive together start the issue once, and a stop never overtakes the start that waits.
 *
 * Steps 6 to 10 are work of the ticket (`outside-request.ts`): no limit refuses them. A waiting
 * request is in memory only; the store lists its ids, and `endLostChecks` puts the line of step 7
 * on the ticket of each one that a restart ended.
 *
 * A start launches `pan start <ID> --plan auto`, or `pan resume <ID>`, or joins the agent that
 * already runs. `--force` is never passed, so a paused or troubled agent stays held (D-12). Nothing
 * waits for the launched command: a follower records a failure later. Comments are the mirror's
 * work (`github-mirror-service.ts`); this module writes the record and asks for a refresh.
 *
 * Logs carry one line per delivery, `[github-agent] <eventId> <outcome>`: never a login, a title, a
 * text or a token.
 */
import { randomUUID } from 'node:crypto';

import {
  decodeDelegation,
  delegationKey,
  githubRequest,
  type DelegationCommand,
  type DelegationDecodeResult,
  type DelegationInstall,
} from '@overdeck/contracts';

import { trackerCommentRef } from '../../../lib/tracker/foreign-comments.js';
import { buildTrackerTextEnvelope } from '../../../lib/tracker/untrusted-text.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { loadGitHubAppConfig, resolveAppBotLogin } from '../../../lib/github-app.js';
import { resolveRepoInstallationId } from '../../../lib/github-app-installations.js';
import { addReaction, readIssueComment, readIssueRequest, repoPermission, type GitHubReactionPlace, type GitHubRepoPermission, type GitHubTextSource } from '../../../lib/github-issue-comments.js';
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import { missingHomeForOutside } from '../../../lib/issue-home.js';
import { loadProjectsConfigSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { isIssueOurs } from '../../../lib/projects/responsible.js';
import { parseGitHubRepos, resolveGitHubIssue, resolveTrackerType } from '../../../lib/tracker-utils.js';
import type { WebhookPayload } from '../../../lib/webhook-handlers.js';
import { type ApprovalGate, approvalGate, type ApprovedMessage, type GateDoor, isPassed, NO_MODEL, type Passed, type WrittenMessage } from './approval-gate.js';
import { approvedWriter } from './approved-writer.js';
import { type ChatReactions, chatReactions, markerOf, type ReactionPort, type ReactionTarget } from './chat-reactions.js';
import {
  answerableFromTracker,
  answerFor,
  answerQuestionAsOperator,
  deliverOnce,
  messageIssueAgent,
  pendingQuestionsOf,
  runningAgentOf,
  DeliveryQueue,
  InflightStarts,
  type InflightStart,
  launchIssueCommand,
  workAgentAction,
  type LaunchedCommand,
  type WorkAgentAction,
} from './delegation-agents.js';
import { goesOn, withGateLine, withoutLineOf } from './gate-lines.js';
import { githubOwner } from './gate-owners.js';
import {
  currentGitHubDelegations,
  GITHUB_NOTE_TEXT,
  githubDelegationKey,
  type GitHubDelegationRecord,
  type GitHubDelegationStore,
  type GitHubNote,
} from './github-delegations.js';
import { currentIntegrationLedger, type IntegrationLedgerStore } from './integration-ledger.js';
import { asOutsideRequest } from './outside-request.js';

/** PAN-7796: the waits between two tries to read the sender's access; the last one repeats. */
const ACCESS_RETRY_WAITS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
/** How long a request waits for GitHub's answer, from its arrival. */
export const ACCESS_WAIT_MS = 5 * 60_000;
/** The most of a comment that reaches the agent. */
const REQUEST_MAX_CHARS = 8000;

export interface GitHubDelivery {
  readonly event: 'issues' | 'issue_comment';
  /** The raw request body the signature covers. */
  readonly body: string;
  readonly payload: WebhookPayload;
  /** True only when the route checked the body against the App's webhook secret. */
  readonly verified: boolean;
}

export type GitHubReceipt =
  | { readonly kind: 'ignored'; readonly reason: string }
  | { readonly kind: 'denied'; readonly reason: string }
  | { readonly kind: 'duplicate' }
  /** Nothing ran and nothing was claimed: the same delivery can run later. */
  | { readonly kind: 'unavailable'; readonly reason: string; readonly issueUrl: string | null }
  | { readonly kind: 'done' | 'failed'; readonly outcome: string; readonly issueUrl: string };

/** What the project mapping reads from the GITHUB_REPOS setting and projects.yaml. */
export interface GitHubProjectLookups {
  repos(): readonly { readonly owner: string; readonly repo: string; readonly prefix: string }[];
  trackerOf(issueId: string): string;
  repoOf(issueId: string): { readonly owner: string; readonly repo: string; readonly number: number } | null;
  projectOf(issueId: string): { readonly projectKey: string; readonly projectPath: string } | null;
  /** PAN-7807: how to choose a project for an issue without a home, else null. */
  missingHome(issueId: string): string | null;
  /** A project whose code is in this repository but whose issues are in Jira; `repos()` leaves it out. */
  hasJiraProject(repository: string): boolean;
}

export type GitHubIssueMapping =
  | { readonly ok: true; readonly issueId: string; readonly projectKey: string; readonly projectPath: string }
  | { readonly ok: false; readonly note: 'no_project' | 'repo_mismatch' | 'tracker_mismatch' }
  | { readonly ok: false; readonly note: 'no_home'; readonly issueId: string };

/** Process memory of the intake. Lost on a dashboard restart. */
export class GitHubDelegationRuntime {
  /** The starts and resumes launched here that have not exited yet. */
  readonly inflight = new InflightStarts();
  /** One chain per record key (step 10). */
  readonly requests = new DeliveryQueue();
  readonly deliveries = new DeliveryQueue();
  readonly stopping = new Set<string>();
  private readonly followers = new Set<Promise<void>>();

  /** Runs `work` after the receipt. A follower never throws; its failure is dropped. */
  follow(work: Promise<void>): void {
    const guarded = work.catch(() => undefined);
    this.followers.add(guarded);
    void guarded.then(() => this.followers.delete(guarded));
  }

  async idle(): Promise<void> {
    while (this.followers.size > 0) await Promise.all([...this.followers]);
  }
}

const defaultRuntime = new GitHubDelegationRuntime();

/** Resolves once every follower started so far has settled (tests). */
export function idle(runtime: GitHubDelegationRuntime = defaultRuntime): Promise<void> {
  return runtime.idle();
}

/** Whether a start or resume launched here for the issue has not exited; the mirror then says `starting`. */
export function githubStartInFlight(issueId: string, runtime: GitHubDelegationRuntime = defaultRuntime): boolean {
  return runtime.inflight.get(issueId) !== undefined;
}

export interface GitHubDelegationDeps {
  config(): Promise<{ readonly repositories: readonly string[]; readonly assignee: string | null }>;
  /** `<app-slug>[bot]`, or null without an App; throws when the App cannot be read. */
  botLogin(): Promise<string | null>;
  appId(): string | null;
  installationOf(owner: string, repo: string): Promise<string | null>;
  permissionOf(owner: string, repo: string, login: string): Promise<GitHubRepoPermission>;
  readonly gate: Pick<ApprovalGate, 'admit'>;
  readonly owner: typeof githubOwner;
  readonly readComment: typeof readIssueComment;
  readonly readIssue: typeof readIssueRequest;
  ledger(): Pick<IntegrationLedgerStore, 'apply' | 'record' | 'release'> | null;
  store(): Pick<GitHubDelegationStore, 'get' | 'update' | 'openCheck' | 'closeCheck'> | null;
  readonly projects: GitHubProjectLookups;
  readonly reactions: Pick<ChatReactions, 'seen' | 'startsWhen' | 'startFailed'>;
  runningAgent: typeof runningAgentOf;
  pendingQuestions: typeof pendingQuestionsOf;
  answerQuestion: typeof answerQuestionAsOperator;
  messageAgent: typeof messageIssueAgent;
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  /** Asks the mirror to bring the record's comments up to date. */
  refresh(key: string): void;
  now(): number;
  newId(): string;
  log(line: string): void;
  readonly runtime: GitHubDelegationRuntime;
}

/** The mirror as the intake sees it. */
export interface GitHubMirrorPort {
  reconcileNow(key?: string): Promise<void>;
}

let mirror: GitHubMirrorPort | null = null;

export function setGitHubMirror(v: GitHubMirrorPort | null): void {
  mirror = v;
}

export function currentGitHubMirror(): GitHubMirrorPort | null {
  return mirror;
}

/** The lookups over projects.yaml and GITHUB_REPOS; the Slack handler maps issue links with them too. */
export const githubProjectLookups: GitHubProjectLookups = {
  repos: parseGitHubRepos,
  trackerOf: resolveTrackerType,
  repoOf: (issueId) => {
    const resolved = resolveGitHubIssue(issueId);
    return resolved.isGitHub ? resolved : null;
  },
  projectOf: (issueId) => resolveProjectFromIssueSync(issueId),
  missingHome: (issueId) => missingHomeForOutside(issueId)?.message ?? null,
  hasJiraProject: (repository) =>
    Object.values(loadProjectsConfigSync().projects).some(
      (project) => project.tracker === 'jira' && project.github_repo?.toLowerCase() === repository,
    ),
};

function defaultDeps(): GitHubDelegationDeps {
  return {
    config: async () => (await loadConfigNoMigration()).config.integrations.github,
    botLogin: resolveAppBotLogin,
    appId: () => loadGitHubAppConfig()?.appId ?? null,
    installationOf: (owner, repo) => resolveRepoInstallationId(owner, repo),
    permissionOf: repoPermission,
    gate: approvalGate,
    owner: githubOwner,
    readComment: readIssueComment,
    readIssue: readIssueRequest,
    ledger: currentIntegrationLedger,
    store: currentGitHubDelegations,
    projects: githubProjectLookups,
    reactions: chatReactions,
    runningAgent: runningAgentOf,
    pendingQuestions: pendingQuestionsOf,
    answerQuestion: answerQuestionAsOperator,
    messageAgent: messageIssueAgent,
    workAgentAction,
    launch: launchIssueCommand,
    refresh: (key) => void currentGitHubMirror()?.reconcileNow(key),
    now: Date.now,
    newId: randomUUID,
    log: (line) => console.log(line),
    runtime: defaultRuntime,
  };
}

/**
 * The Overdeck issue a GitHub issue is, or why there is none (D-20). Exactly one prefix must claim
 * the repository, and the issue id it gives must resolve back to the same repository and number.
 */
export function mapGitHubIssue(repository: string, number: number, lookups: GitHubProjectLookups): GitHubIssueMapping {
  const wanted = repository.toLowerCase();
  const prefixes = new Set(
    lookups
      .repos()
      .filter((row) => `${row.owner}/${row.repo}`.toLowerCase() === wanted)
      .map((row) => row.prefix.toUpperCase()),
  );
  const [prefix] = prefixes;
  if (prefix === undefined) return { ok: false, note: lookups.hasJiraProject(wanted) ? 'tracker_mismatch' : 'no_project' };
  if (prefixes.size > 1) return { ok: false, note: 'repo_mismatch' };
  const issueId = `${prefix}-${number}`;
  if (lookups.trackerOf(issueId) !== 'github') return { ok: false, note: 'tracker_mismatch' };
  const repo = lookups.repoOf(issueId);
  if (repo === null || `${repo.owner}/${repo.repo}`.toLowerCase() !== wanted || repo.number !== number) {
    return { ok: false, note: 'repo_mismatch' };
  }
  if (lookups.missingHome(issueId) !== null) return { ok: false, note: 'no_home', issueId };
  const project = lookups.projectOf(issueId);
  if (project === null) return { ok: false, note: 'no_project' };
  return { ok: true, issueId, projectKey: project.projectKey, projectPath: project.projectPath };
}

/** What 👀 and 👍 stand on (PAN-8485): the comment, or the issue when the request is in its text or an assignment. Null for a review, which has no reactions. */
export function gitHubReactionTarget(
  installationId: string, repository: string, number: number, source: { readonly kind: GitHubTextSource['kind'] | 'assigned'; readonly id?: number },
): ReactionTarget | null {
  const { kind, id } = source;
  if (kind === 'review') return null;
  return { provider: 'github', installationId, place: repository, eventId: kind === 'comment' || kind === 'review-comment' ? `${kind}:${id}` : `issue:${number}` };
}

/** Reacts as the App. */
export function gitHubReactionPort(react: typeof addReaction = addReaction): ReactionPort {
  return {
    async react({ place = '', eventId }, step) {
      const [owner = '', repo = ''] = place.split('/');
      const [kind, id] = eventId.split(':') as [GitHubReactionPlace['kind'], string];
      await withGitHubEvent('issue-write', place, () => react(owner, repo, { kind, id: Number(id) }, step === 'seen' ? 'eyes' : '+1'));
    },
  };
}

type Obj = Readonly<Record<string, unknown>>;

/** A nested object of the payload, or an empty one: every field is read defensively. */
function objOf(value: unknown): Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Obj) : {};
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The facts of one request. Plain data: a waiting request is stored with them. */
interface RequestFacts {
  readonly key: string;
  readonly installationId: string;
  /** Lower case. */
  readonly repository: string;
  readonly number: number;
  readonly isPrivate: boolean;
  readonly login: string;
  readonly closed: boolean;
  /** Null when the request is no comment. */
  readonly commentedAt: number | null;
  readonly issueUrl: string;
  readonly source: RequestSource;
}

/** A request that the gate has not seen yet. */
interface Asked extends RequestFacts {
  readonly deps: GitHubDelegationDeps;
  readonly store: NonNullable<ReturnType<GitHubDelegationDeps['store']>>;
}

/** One accepted request and everything its action needs. */
interface Request extends Asked {
  readonly passed: Passed;
  /** Who wrote it, when the owner approved it. */
  readonly writer?: ApprovedMessage['writer'];
}

/** Where the words of a request are, to read them again. */
type RequestSource =
  | { readonly kind: 'comment'; readonly id: number }
  | { readonly kind: 'body' }
  | { readonly kind: 'assigned'; readonly assignee: string };

/** A start as the gate keeps it. */
export interface GitHubWaiting extends RequestFacts {
  readonly command: Start;
}

type ActionResult = { readonly kind: 'done' | 'failed'; readonly outcome: string };

export async function delegateGitHub(delivery: GitHubDelivery, deps: GitHubDelegationDeps = defaultDeps()): Promise<GitHubReceipt> {
  const eventId = deps.newId();
  const receipt = await receive(delivery, eventId, deps);
  const detail = 'reason' in receipt ? ` ${receipt.reason}` : 'outcome' in receipt ? ` ${receipt.outcome}` : '';
  deps.log(`[github-agent] ${eventId} ${receipt.kind}${detail}`);
  return receipt;
}

async function receive(delivery: GitHubDelivery, eventId: string, deps: GitHubDelegationDeps): Promise<GitHubReceipt> {
  const arrivedAt = Date.now();
  // 1-2. Before any network call or file write.
  if (!delivery.verified) return { kind: 'ignored', reason: 'unverified' };
  const payload = objOf(delivery.payload);
  const fullName = textOf(objOf(payload['repository'])['full_name'])?.toLowerCase() ?? '';
  const config = await deps.config();
  if (!config.repositories.includes(fullName)) return { kind: 'ignored', reason: 'not_enabled' };
  const [owner = '', repo = ''] = fullName.split('/');

  // 3. The installation and the App.
  const installation = objOf(payload['installation'])['id'];
  if (typeof installation !== 'number') return { kind: 'ignored', reason: 'no_installation' };
  const installationId = String(installation);
  const issue = objOf(payload['issue']);
  const issueUrl = textOf(issue['html_url']);
  const unavailable = (reason: string): GitHubReceipt => ({ kind: 'unavailable', reason, issueUrl });
  let botLogin: string | null;
  try {
    botLogin = await deps.botLogin();
  } catch {
    // Without the App's name nobody can tell whether this is a request, so it is asked for as one.
    const again = await asOutsideRequest(fullName, () => untilAnswered(arrivedAt, async () => ({ login: await deps.botLogin() })));
    if (again === null) return unavailable('app_unreadable');
    botLogin = again.login;
  }
  if (botLogin === null) return { kind: 'ignored', reason: 'no_app' };
  const viaApp = objOf(objOf(payload['comment'])['performed_via_github_app'])['id'];
  if (viaApp !== undefined && String(viaApp) === deps.appId()) return { kind: 'ignored', reason: 'echo' };

  // 4. The request in the body, if there is one.
  const sender = objOf(payload['sender']);
  const now = deps.now();
  const envelope = { v: 2, eventId, provider: 'github', installationId, receivedAt: now, actorId: String(sender['id']), body: delivery.body };
  const install: DelegationInstall = {
    provider: 'github',
    installationId,
    capabilities: { start: true, stop: true, steer: true },
    github: { mention: botLogin.replace(/\[bot\]$/, ''), assignee: config.assignee },
  };
  const asked = decodeDelegation(envelope, install);
  if (!asked.ok && asked.code === 'unrecognized_event') return { kind: 'ignored', reason: 'not_addressed' };

  // 5. Only the primary dashboard has the ledger and the records.
  const ledger = deps.ledger();
  const store = deps.store();
  if (ledger === null || store === null) return unavailable('not_primary');
  const deny = async (result: DelegationDecodeResult & { readonly ok: false }): Promise<GitHubReceipt> => {
    await ledger.apply(result, now);
    return { kind: 'denied', reason: result.code };
  };
  if (!asked.ok) return deny(asked);

  const login = textOf(sender['login']) ?? '';
  const number = Number(issue['number']);
  const mapping = mapGitHubIssue(fullName, number, deps.projects);
  // PAN-7850: the dashboard that is responsible for the issue answers it.
  if (mapping.ok && !isIssueOurs(mapping.issueId)) return { kind: 'ignored', reason: 'elsewhere' };
  const comment = objOf(payload['comment']);
  const commentedAt = Date.parse(textOf(comment['created_at']) ?? '');
  const source: RequestSource = payload['comment'] !== undefined
    ? { kind: 'comment', id: Number(comment['id']) }
    : payload['action'] === 'assigned' ? { kind: 'assigned', assignee: config.assignee ?? '' } : { kind: 'body' };
  const request: Asked = {
    deps,
    store,
    key: githubDelegationKey(installationId, fullName, number),
    installationId,
    repository: fullName,
    number,
    isPrivate: objOf(payload['repository'])['private'] === true,
    login,
    commentedAt: Number.isNaN(commentedAt) ? null : commentedAt,
    closed: issue['state'] === 'closed',
    issueUrl: issueUrl ?? `https://github.com/${fullName}/issues/${number}`,
    source,
  };

  /** Steps 6 to 8: the command this request may run, or the receipt that ends it. */
  async function claim(command: DelegationCommand): Promise<DelegationCommand | GitHubReceipt> {
    // 6-7. GitHub's own answers: the installation that covers the repository, and what the sender may do in it now.
    const access = await untilAnswered(arrivedAt, async () => {
      const covering = await deps.installationOf(owner, repo);
      return { covering, permission: covering === installationId ? await deps.permissionOf(owner, repo, login) : null };
    });
    if (access === null) {
      await recordUnproven(request, command, ledger!, now);
      return unavailable('access_unproven');
    }
    const { covering, permission } = access;
    if (covering !== installationId) return deny({ ok: false, code: 'cross_install', deliveryId: eventId });

    // 8. Claim the event.
    const permitted = permission === 'admin' || permission === 'write';
    const decoded = decodeDelegation(envelope, { ...install, installationId: covering, allowedActorIds: permitted ? [command.actorId] : [] });
    if (!decoded.ok) return deny(decoded);
    return (await ledger!.apply(decoded, now)).length === 0 ? { kind: 'duplicate' } : decoded.command;
  }

  async function decide(command: DelegationCommand): Promise<GitHubReceipt> {
    // Best effort: a list that cannot be written must not stop the request.
    const claimed = await claim(command).finally(() => request.store.closeCheck(eventId).catch(() => undefined));
    if ('kind' in claimed) return claimed;
    try {
      // 9. The gate. It tells the writer itself.
      const { deps: _deps, store: _store, ...facts } = request;
      const admission = await deps.gate.admit({
        door: 'github',
        eventKey: delegationKey(claimed),
        payload: { ...facts, command: claimed },
        writer: { id: claimed.actorId, name: login },
        owner: await deps.owner(),
        read: async () => (claimed.action === 'start' && !request.closed ? written({ ...facts, command: claimed }, deps.projects) : NO_MODEL),
      });
      if (isPassed(admission) || 'waits' in admission) deps.reactions.seen(reactionOn(request));
      if (!isPassed(admission)) {
        return 'waits' in admission
          ? { kind: 'done', outcome: 'waits', issueUrl: request.issueUrl }
          : { kind: 'failed', outcome: admission.refused, issueUrl: request.issueUrl };
      }
      // 10. Run it.
      const result = await runCommand({ ...request, passed: admission }, claimed);
      deps.refresh(request.key);
      return { ...result, issueUrl: request.issueUrl };
    } catch {
      // The entry, the record or the agent's state could not be read or written, and nothing was launched: free
      // the event, so a redelivery runs it.
      await ledger!.release(delegationKey(claimed)).catch(() => undefined);
      return unavailable('local_failure');
    }
  }

  await store.openCheck({ id: eventId, installationId, repository: fullName, number, isPrivate: request.isPrivate, login }).catch(() => undefined);
  const receipt = await asOutsideRequest(`${fullName}#${number}`, () => inTurn(request, () => decide(asked.command)));
  return receipt ?? unavailable('local_failure');
}

/** Runs `work` after every earlier request of the same record; null when it threw. */
async function inTurn<T>(request: Asked, work: () => Promise<T>): Promise<T | null> {
  let value: T | null = null;
  await request.deps.runtime.requests.run(request.key, async () => {
    value = await work();
  });
  return value;
}

/** D-5, D-7: the live answer, never cached; null when none came in the time a request waits. */
async function untilAnswered<T>(arrivedAt: number, ask: () => Promise<T>): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ask();
    } catch {
      const wait = ACCESS_RETRY_WAITS_MS[Math.min(attempt, ACCESS_RETRY_WAITS_MS.length - 1)]!;
      if (Date.now() + wait > arrivedAt + ACCESS_WAIT_MS) return null;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** D-7: keep the request where the operator sees it, and say on the issue why nothing ran. Best effort. */
async function recordUnproven(
  request: Asked,
  command: DelegationCommand,
  ledger: Pick<IntegrationLedgerStore, 'record'>,
  now: number,
): Promise<void> {
  if (command.action === 'progress') return;
  const { deps } = request;
  await ledger
    .record({
      at: now,
      deliveryId: command.event.deliveryId,
      provider: 'github',
      installationId: request.installationId,
      action: command.action,
      disposition: 'run',
      actorId: command.actorId,
      subject: command.subject,
    })
    .catch(() => undefined);
  await note(request, mapGitHubIssue(request.repository, request.number, deps.projects), 'access_unproven').catch(() => undefined);
  deps.refresh(request.key);
}

/**
 * PAN-7796: puts the line of step 7 on the ticket of each request whose check was open when the last
 * dashboard ended. Its text is gone, so it cannot run. Called at boot, before the first delivery.
 */
export async function endLostChecks(
  store: Pick<GitHubDelegationStore, 'update' | 'openChecks' | 'closeCheck'>,
  deps: Pick<GitHubDelegationDeps, 'projects' | 'now' | 'newId' | 'log'> = defaultDeps(),
): Promise<void> {
  for (const check of await store.openChecks()) {
    const noted = { ...check, store, deps, key: githubDelegationKey(check.installationId, check.repository, check.number) };
    await note(noted, mapGitHubIssue(check.repository, check.number, deps.projects), 'access_unproven');
    await store.closeCheck(check.id);
    deps.log(`[github-agent] ${check.id} ended by a restart`);
  }
}

/** What a record needs to know of a request. */
type Noted = Pick<RequestFacts, 'key' | 'installationId' | 'repository' | 'number' | 'isPrivate' | 'login'> & {
  readonly deps: Pick<GitHubDelegationDeps, 'now' | 'newId'>;
  readonly store: Pick<GitHubDelegationStore, 'update'>;
};

/** A record for an issue that has none, or for its next run. */
function newRecord(request: Noted, mapping: GitHubIssueMapping, createdAt: number): GitHubDelegationRecord {
  return {
    key: request.key,
    installationId: request.installationId,
    repository: request.repository,
    number: request.number,
    isPrivate: request.isPrivate,
    issueId: 'issueId' in mapping ? mapping.issueId : null,
    projectKey: mapping.ok ? mapping.projectKey : null,
    runId: request.deps.newId(),
    state: 'refused',
    note: null,
    requestedBy: request.login,
    statusCommentId: null,
    statusHash: null,
    statusDirty: true,
    question: null,
    postedKeys: [],
    lastState: null,
    createdAt,
    updatedAt: createdAt,
  };
}

/** Writes what the request led to. A running run stays `started`; any other record becomes `refused`. */
async function note(request: Noted, mapping: GitHubIssueMapping, value: GitHubNote): Promise<void> {
  const now = request.deps.now();
  await request.store.update(
    request.key,
    (current) => {
      const base = withoutLineOf(current ?? newRecord(request, mapping, now), request.login);
      return {
        ...base,
        issueId: base.issueId ?? ('issueId' in mapping ? mapping.issueId : null),
        projectKey: base.projectKey ?? (mapping.ok ? mapping.projectKey : null),
        isPrivate: request.isPrivate,
        requestedBy: request.login,
        state: base.state === 'started' ? 'started' : 'refused',
        note: value,
        statusDirty: true,
      };
    },
    now,
  );
}

/** A status line of the approval gate. The note and the state of a run stay as they are. */
async function tellInStatus(request: Noted, mapping: GitHubIssueMapping, text: string): Promise<void> {
  const now = request.deps.now();
  await request.store.update(
    request.key,
    (current) => {
      const base = current !== null && goesOn(current, request.login) ? current : newRecord(request, mapping, current?.createdAt ?? now);
      return { ...base, isPrivate: request.isPrivate, gateLines: withGateLine(base.gateLines, { writer: request.login, text, at: now }), statusDirty: true };
    },
    now,
  );
}

/** Nothing that a model reads may follow a message that the gate let through as `no-model`. */
function mustReachModel({ passed }: Request): void {
  if (passed.by === 'no-model') throw new Error('this request did not pass the approval gate');
}

/** Joins the issue's running run, or opens a new one with its own comments. Returns the run id. */
async function openRun(request: Request, mapping: GitHubIssueMapping, value: GitHubNote): Promise<string> {
  mustReachModel(request);
  const now = request.deps.now();
  /** A comment that said a request waits goes on as the comment of the run. */
  const opened = (current: GitHubDelegationRecord | null): GitHubDelegationRecord => ({
    ...newRecord(request, mapping, current?.createdAt ?? now),
    ...(current !== null && goesOn(current, request.login) && { runId: current.runId, statusCommentId: current.statusCommentId, gateLines: current.gateLines }),
    startedByOwner: request.passed.by === 'owner',
  });
  const joined = (current: GitHubDelegationRecord | null) => (current?.state === 'started' ? current : opened(current));
  const record = await request.store.update(
    request.key,
    (current) => ({
      ...withoutLineOf(joined(current), request.login),
      isPrivate: request.isPrivate,
      requestedBy: request.login,
      state: 'started',
      note: value,
      statusDirty: true,
    }),
    now,
  );
  return record!.runId;
}

async function runCommand(request: Request, command: DelegationCommand): Promise<ActionResult> {
  const mapping = mapGitHubIssue(request.repository, request.number, request.deps.projects);
  if (!mapping.ok) {
    await note(request, mapping, mapping.note);
    return { kind: 'failed', outcome: mapping.note };
  }
  if (request.deps.runtime.stopping.has(request.key)) return { kind: 'failed', outcome: 'stopping' };
  switch (command.action) {
    case 'stop':
      return stop(request, mapping);
    case 'start':
      return start(request, mapping, command);
    default:
      return { kind: 'failed', outcome: 'unsupported' };
  }
}

/** The sources of this intake have no review, so there is always a target. */
const reactionOn = ({ installationId, repository, number, source }: RequestFacts): ReactionTarget => gitHubReactionTarget(installationId, repository, number, source)!;

type Mapped = Extract<GitHubIssueMapping, { ok: true }>;

type Start = Extract<DelegationCommand, { action: 'start' }>;

async function start(request: Request, mapping: Mapped, command: Start): Promise<ActionResult> {
  const { deps } = request;
  const { inflight } = deps.runtime;
  const { issueId } = mapping;
  if (request.closed) {
    await note(request, mapping, 'issue_closed');
    return { kind: 'failed', outcome: 'issue_closed' };
  }
  const pending = inflight.get(issueId);
  const action = pending ? 'running' : await deps.workAgentAction(issueId);
  if (action === 'blocked') {
    await note(request, mapping, 'agent_blocked');
    return { kind: 'failed', outcome: 'agent_blocked' };
  }
  if (action === 'running') {
    const runId = await openRun(request, mapping, 'already_running');
    if (command.text) queueReply(request, issueId, runId, command.text, command.event.id, pending);
    else deps.reactions.startsWhen(reactionOn(request), { kind: 'agent', issueId });
    return { kind: 'done', outcome: 'attached' };
  }

  const resume = action === 'resume';
  const runId = await openRun(request, mapping, resume ? 'resuming' : 'starting');
  let launched: LaunchedCommand;
  try {
    launched = await deps.launch(resume ? ['resume', issueId] : ['start', issueId, '--plan', 'auto'], { issueId, cwd: mapping.projectPath });
  } catch {
    await startFailed(request, runId).catch(() => undefined);
    return { kind: 'failed', outcome: 'launch_failed' };
  }
  const entry = inflight.track(issueId, launched.completion);
  deps.reactions.startsWhen(reactionOn(request), { kind: 'agent', issueId });
  // Reserve the first position now. The planner's comment page can omit the trigger.
  if (command.text) queueReply(request, issueId, runId, command.text, command.event.id, entry);
  deps.runtime.follow(launched.completion.catch(async () => {
    deps.reactions.startFailed(reactionOn(request));
    // A stop that waits for this command sets the run's final state itself.
    if (!entry.stopping) await startFailed(request, runId);
  }));
  return { kind: 'done', outcome: resume ? 'resumed' : 'started' };
}

/** The start or resume command failed: ends the run, unless it ended or was replaced meanwhile. */
async function startFailed(request: Request, runId: string): Promise<void> {
  await request.store.update(
    request.key,
    (current) =>
      current?.runId === runId && current.state === 'started' ? { ...current, state: 'failed', note: 'start_failed', statusDirty: true } : null,
    request.deps.now(),
  );
  request.deps.refresh(request.key);
}

async function stop(request: Request, mapping: Mapped): Promise<ActionResult> {
  const { deps, store, key } = request;
  const { issueId } = mapping;
  const run = await store.get(key);
  if (run?.state !== 'started' || run.issueId !== issueId || run.projectKey !== mapping.projectKey) {
    await note(request, mapping, 'nothing_to_stop');
    return { kind: 'failed', outcome: 'nothing_to_stop' };
  }
  await note(request, mapping, 'stopping');
  deps.runtime.stopping.add(key);
  const startExit = deps.runtime.inflight.claimForStop(issueId);
  async function kill(): Promise<void> {
    if (startExit) await startExit;
    const launched = await deps.launch(['kill', issueId], { issueId, cwd: mapping.projectPath });
    await launched.completion;
  }
  async function finish(ok: boolean): Promise<void> {
    await store.update(key, (current) => current?.runId === run?.runId && current?.state === 'started'
      ? { ...current, state: ok ? 'stopped' : 'started', note: ok ? 'stopped' : 'stop_failed', statusDirty: true }
      : null, deps.now());
    deps.refresh(key);
  }
  deps.runtime.follow(kill().then(() => finish(true), () => finish(false)).finally(() => deps.runtime.stopping.delete(key)));
  return { kind: 'done', outcome: 'stopping' };
}

/** The mirror and intake must agree on which questions can leave the dashboard (moved in PAN-6508). */
export const githubAnswerable = answerableFromTracker;

function queueReply(
  request: Request, issueId: string, runId: string, text: string, eventId: string, launch: InflightStart | undefined,
): void {
  mustReachModel(request);
  const { deps, key, store } = request;
  deps.runtime.follow(deps.runtime.deliveries.run(issueId, async () => {
    // Only the delivery waits. A rejected launch cancels each dependent queue entry.
    if (launch) {
      await launch.completion;
      if (launch.stopping) return;
    }
    const run = await store.get(key);
    if (run?.runId !== runId || run.state !== 'started' || deps.runtime.stopping.has(key)) return;
    const outcome = await reply(request, issueId, run.question, text, eventId).catch(() => 'message_failed' as const);
    await store.update(key, (current) => {
      if (current?.runId !== runId || current.state !== 'started' || deps.runtime.stopping.has(key)) return null;
      const answered = outcome === 'answer_sent' && current.question?.toolId === run.question?.toolId;
      return { ...current, question: answered ? null : current.question, note: outcome, statusDirty: true };
    }, deps.now());
    deps.refresh(key);
  }));
}

async function reply(
  request: Request, issueId: string, posted: GitHubDelegationRecord['question'], text: string, eventId: string,
): Promise<GitHubNote> {
  const { deps } = request;
  const agentId = await deps.runningAgent(issueId);
  if (!agentId) return 'message_failed';
  if (posted && request.commentedAt !== null && request.commentedAt >= posted.postedAt) {
    const set = (await deps.pendingQuestions(agentId)).find((q) => q.toolId === posted.toolId);
    if (set && githubAnswerable(set)) {
      const option = /^\d+$/.test(text) ? set.questions[0]?.options[Number(text) - 1] : undefined;
      const answer = answerFor(set, 0, option?.label ?? text);
      const { status = 200, body } = await deps.answerQuestion(agentId, { answers: [answer], toolUseId: set.toolId });
      if (status >= 200 && status < 300 && body['deliveryOk'] !== false) return 'answer_sent';
      if ((status !== 404 && status !== 409) || body['code'] === 'owned-by-other' || body['code'] === 'decision-busy') {
        return 'message_failed';
      }
    }
  }
  const envelope = buildTrackerTextEnvelope({ source: 'github', kind: 'comment', text: text.slice(0, REQUEST_MAX_CHARS) });
  const who = request.writer === undefined ? 'A person' : `${approvedWriter('GitHub', request.writer)},`;
  const message = `${who} commented on the GitHub issue of ${issueId}. Their comment:\n${envelope}`;
  const result = await deliverOnce(deps.messageAgent, agentId, message, { caller: 'github-reply', dedupKey: `github:${eventId}` });
  const marker = markerOf(message);
  if (result === 'sent' && marker !== null) deps.reactions.startsWhen(reactionOn(request), { kind: 'message', to: 'agent', name: agentId, marker });
  return `message_${result}`;
}

/** What the owner reads for a request without words. */
function startSentence({ repository, number, source }: Pick<GitHubWaiting, 'repository' | 'number' | 'source'>, projects: GitHubProjectLookups): string {
  const mapping = mapGitHubIssue(repository, number, projects);
  const issue = mapping.ok ? mapping.issueId : `${repository}#${number}`;
  return source.kind === 'assigned' ? `Start ${issue} (assigned to @${source.assignee}).` : `Start ${issue}.`;
}

/** What the gate keeps of a start. An issue without a project gets a fixed answer only. */
function written(waiting: GitHubWaiting, projects: GitHubProjectLookups): WrittenMessage {
  const { repository, number, key, command } = waiting;
  const mapping = mapGitHubIssue(repository, number, projects);
  if (!mapping.ok) return NO_MODEL;
  return {
    target: { issueId: mapping.issueId, conversation: null, projectKey: mapping.projectKey, projects: [] },
    place: { key: repository, label: `${repository}#${number}` },
    threadKey: key,
    text: command.text?.slice(0, REQUEST_MAX_CHARS) ?? startSentence(waiting, projects),
  };
}

/** Why an approved request started nothing, as a whole sentence. */
function nothingStartedText(waiting: GitHubWaiting, outcome: string, projects: GitHubProjectLookups): string {
  const mapping = mapGitHubIssue(waiting.repository, waiting.number, projects);
  const missingHome = !mapping.ok && mapping.note === 'no_home' ? projects.missingHome(mapping.issueId) : null;
  const text = missingHome ?? GITHUB_NOTE_TEXT[outcome === 'launch_failed' ? 'start_failed' : (outcome as GitHubNote)];
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** GitHub at the approval gate. Everything is asked of GitHub again when the owner decides (NFR-1). */
export function githubDoor(deps: GitHubDelegationDeps = defaultDeps()): GateDoor<GitHubWaiting> {
  const placeOf = ({ repository }: GitHubWaiting) => repository.split('/') as [string, string];
  const asRequest = <T>({ repository, number }: GitHubWaiting, work: () => Promise<T>) => asOutsideRequest(`${repository}#${number}`, work);
  const storeNow = () => {
    const store = deps.store();
    if (store === null) throw new Error('the GitHub records are not open');
    return store;
  };

  return {
    name: 'github',
    // The number of a GitHub user is the same everywhere.
    account: () => 'github',
    async tell(waiting, text) {
      await tellInStatus({ ...waiting, deps, store: storeNow() }, mapGitHubIssue(waiting.repository, waiting.number, deps.projects), text);
      deps.refresh(waiting.key);
    },
    comments({ source, repository, number }) {
      if (source.kind !== 'comment') return [];
      const mapping = mapGitHubIssue(repository, number, deps.projects);
      // An entry whose project is gone still holds its comment back.
      return [trackerCommentRef('github', 'issueId' in mapping ? mapping.issueId : `${repository}#${number}`, source.id)];
    },
    allowed: (waiting) => asRequest(waiting, async () => {
      const permission = await deps.permissionOf(...placeOf(waiting), waiting.login);
      return permission === 'admin' || permission === 'write';
    }),
    current: (waiting) => asRequest(waiting, async () => {
      const { source, number } = waiting;
      if (source.kind === 'assigned') {
        const issue = await deps.readIssue(...placeOf(waiting), number);
        return issue?.assignees.some((login) => login.toLowerCase() === source.assignee.toLowerCase()) ? 'same' : 'gone';
      }
      const botLogin = await deps.botLogin();
      if (botLogin === null) return 'unknown';
      const now = source.kind === 'comment' ? await deps.readComment(...placeOf(waiting), source.id) : await deps.readIssue(...placeOf(waiting), number);
      const text = now === null ? null : githubRequest(now.body, botLogin.replace(/\[bot\]$/, ''));
      if (text === null) return 'gone';
      return { text: text.slice(0, REQUEST_MAX_CHARS) || startSentence(waiting, deps.projects) };
    }),
    async run(waiting, as, passed) {
      if (as.text.length > REQUEST_MAX_CHARS) return { ok: false, reason: `A GitHub request can have at most ${REQUEST_MAX_CHARS} characters. Shorten it, then approve it.` };
      const store = storeNow();
      const issue = await asRequest(waiting, () => deps.readIssue(...placeOf(waiting), waiting.number));
      if (issue === null) return { ok: false, reason: 'The issue is not on GitHub any more.' };
      const { text: _text, ...start } = waiting.command;
      // The owner's text, never read for a command again. The sentence of a request without words is not from the writer.
      const command: Start = as.text === startSentence(waiting, deps.projects) ? start : { ...start, text: as.text };
      const request: Request = { ...waiting, closed: issue.state === 'closed', deps, store, passed, writer: as.writer };
      const result = await asRequest(waiting, () => inTurn(request, () => runCommand(request, command)));
      deps.refresh(waiting.key);
      if (result === null) return { ok: false, reason: 'Overdeck could not read or write the state of the agent. Try again.' };
      if (result.kind === 'done') return { ok: true };
      if (result.outcome === 'stopping') return { ok: false, reason: 'The agent of this issue is being stopped. Try again in a moment.' };
      return { ok: true, nothingStarted: nothingStartedText(waiting, result.outcome, deps.projects) };
    },
  };
}
