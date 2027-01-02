/**
 * The Jira delegation intake (PAN-6508 WI-6 and WI-7, FR-1, FR-4, FR-5, NFR-1).
 *
 * A Jira automation rule posts ids to a Jira trigger (`POST /hooks/<id>/<secret>`, or the directory
 * inbox): `{"v":1,"event":"label","issue":"ACME-12"}` or `{"v":1,"event":"comment","issue":"ACME-12",
 * "comment":"10042"}`. The URL secret proves who sent the delivery, never who acted, so the delivery
 * is only a hint (D-2): `delegateJira` reads the label change or the comment back from the trigger's
 * own Jira site with the project's credentials, and the actor, action, text and event id come only
 * from that read. The site is the trigger's project's site, never the delivery's (D-3). In order,
 * the first match ends:
 *
 * 1. The delivery's issue key must use the trigger's project prefix.
 * 2. Read from Jira. `label`: the issue (its current key must be the delivery's), the start label
 *    must be on it, and the newest label change that added it gives actor, time and event id.
 *    `comment`: the comment, which must be a command comment (else `ignored`), and the issue, whose
 *    current key must be the delivery's.
 * 3. Jira failures: not found is unproven; any other error is `unavailable` (60 s, 300 s for an
 *    auth error) and claims nothing, so the next delivery runs (D-9).
 * 4. No actor, an event older than 24 h 5 min (D-8) or with no readable time, or a comment edited by
 *    someone else is unproven. Unproven means nothing runs and nothing is written to Jira; the
 *    ledger keeps an audit entry when it exists, and the answer carries the dashboard link (D-6).
 * 5. Only the primary dashboard has the ledger and the records.
 * 6-7. The `DelegationCommand`, with disposition `dashboard` for an actor not on the trigger's list,
 *    an unsupported word, or a key another Overdeck project owns (D-7), else `run`.
 * 8. The ledger claims the event (key `jira:<site>:<event id>`), so it runs at most once (FR-4).
 * 9. `dashboard`: the request is recorded and the record's note says why.
 * 10. `run`: on the record's promise chain. The approval gate (PAN-7892) lets the owner's request through,
 *    and what no model reads. Any other request waits in "To approve", and a line of the status comment
 *    says so; after the owner's yes `jiraDoor` runs it, with the event read from Jira again. Then start like `factory-github.ts` through
 *    `delegation-agents.ts` (`pan start <KEY> --plan auto`, `pan resume <KEY>`, or join the agent).
 *    A throw before anything was stored or launched frees the ledger key and answers `unavailable`.
 *
 * Stop and replies (WI-7, FR-5) act only on the issue's current run: with no `started` record, or
 * for a comment written before the run started, a stop notes `nothing_to_stop` and a reply notes
 * `no_run`. A stop waits for an in-flight start, then launches `pan kill <KEY>`. A reply answers the
 * question the mirror posted when it is answerable and the comment is newer (`/overdeck 1` picks
 * option 1), else reaches the agent as one keyed message in the tracker-text envelope.
 *
 * Comments are the mirror's work (`jira-mirror-service.ts`): this module writes the record and asks
 * for a refresh.
 *
 * Delivery and boot (WI-9): `startJiraDelegation` (primary dashboard only, from `anywhere-boot.ts`)
 * creates the record store, the mirror and the port `currentJiraDelegation()` returns; the trigger
 * route and the inbox reach it through `TriggerDeliveryDeps.delegateJira`. `deliverJira` builds the
 * trigger's `JiraSite` from the current `projects.yaml` and maps the receipt to an HTTP answer: 400
 * for a body that is not a Jira delivery, 410 for a project that is gone or not tracked in Jira,
 * 202 for done, failed and unproven, 200 for duplicate and ignored, 503 with Retry-After for
 * unavailable, so the inbox retries it. Logs carry one line per delivery, `[jira-agent] <deliveryId> <outcome>`: never a
 * name, a text or a token.
 */
import { randomUUID } from 'node:crypto';

import { delegationKey, type DelegationCommand, type DelegationDecodeResult } from '@overdeck/contracts';
import { Effect } from 'effect';

import { issueHomeStatus } from '../../../lib/issue-home.js';
import { extractPrefix } from '../../../lib/issue-id.js';
import { getIssuePrefix, getProjectSync, projectsForPrefix } from '../../../lib/projects.js';
import { isIssueOurs } from '../../../lib/projects/responsible.js';
import { trackerCommentRef } from '../../../lib/tracker/foreign-comments.js';
import { buildTrackerTextEnvelope } from '../../../lib/tracker/untrusted-text.js';
import { IssueNotFoundError, TrackerAuthError } from '../../../lib/tracker/interface.js';
import type { JiraTracker } from '../../../lib/tracker/jira.js';
import type { TriggerDeliveryResult } from '../../../lib/triggers/deliver.js';
import { type JiraTriggerTarget, listTriggers } from '../../../lib/triggers/store.js';
import { INBOX_MAX_AGE_MS } from '../../../lib/triggers/inbox.js';
import { type ApprovalGate, approvalGate, type ApprovedMessage, type GateDoor, isPassed, NO_MODEL, type Passed, type WrittenMessage } from './approval-gate.js';
import { approvedWriter } from './approved-writer.js';
import {
  answerableFromTracker,
  answerFor,
  answerQuestionAsOperator,
  deliverOnce,
  DeliveryQueue,
  InflightStarts,
  launchIssueCommand,
  messageIssueAgent,
  pendingQuestionsOf,
  runningAgentOf,
  workAgentAction,
  type InflightStart,
  type LaunchedCommand,
  type WorkAgentAction,
} from './delegation-agents.js';
import { goesOn, withGateLine, withoutLineOf } from './gate-lines.js';
import { jiraOwner } from './gate-owners.js';
import { currentIntegrationLedger, type IntegrationLedgerStore } from './integration-ledger.js';
import { jiraNameOf, jiraNoteText, parseJiraCommand, type JiraCommand } from './jira-comments.js';
import {
  currentJiraDelegations,
  jiraDelegationKey,
  JiraDelegationStore,
  setJiraDelegations,
  type JiraDelegationRecord,
  type JiraNote,
} from './jira-delegations.js';
import { jiraIssueLink, startJiraMirror, type JiraMirror } from './jira-mirror-service.js';
import { asOutsideRequest } from './outside-request.js';

export const JIRA_DELIVERY_MAX_BYTES = 16 * 1024;
const ISSUE_KEY = /^[A-Z][A-Z]{0,9}-\d{1,12}$/;
const RETRY_SECONDS = 60;
const RETRY_AUTH_SECONDS = 300;
/** The most of a comment that reaches the agent. */
const REPLY_MAX_CHARS = 8000;

/** One body an automation rule posted: ids only. */
export interface JiraDelivery {
  readonly event: string;
  /** Upper case. */
  readonly issue: string;
  readonly comment: string | null;
}

/** null when the body is over 16 KiB, not a JSON object, v is not 1, or issue is not LETTERS-NUMBER. */
export function parseJiraDelivery(rawBody: Buffer): JiraDelivery | null {
  if (rawBody.length > JIRA_DELIVERY_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  const issue = typeof body['issue'] === 'string' ? body['issue'].trim().toUpperCase() : '';
  if (body['v'] !== 1 || typeof body['event'] !== 'string' || !ISSUE_KEY.test(issue)) return null;
  const comment = body['comment'];
  return {
    event: body['event'],
    issue,
    comment: typeof comment === 'string' && comment.trim() ? comment.trim() : typeof comment === 'number' ? String(comment) : null,
  };
}

/** The reads delegation makes with the trigger's project's own Jira credentials. */
export type JiraDelegationTracker = Pick<JiraTracker, 'site' | 'currentUser' | 'getDelegationIssue' | 'getCommentDetail'>;

/** One Jira trigger as the intake sees it. */
export interface JiraSite {
  readonly target: JiraTriggerTarget;
  /** The project's issue prefix, upper case. */
  readonly prefix: string;
  readonly tracker: JiraDelegationTracker;
}

export type JiraReceipt =
  | { readonly kind: 'ignored'; readonly reason?: string }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'unproven'; readonly reason: string; readonly url: string }
  | { readonly kind: 'unavailable'; readonly reason: string; readonly retryAfterSeconds: number }
  | { readonly kind: 'done' | 'failed'; readonly outcome: string; readonly issue: string };

/** Process memory of the intake. Lost on a dashboard restart. */
export class JiraDelegationRuntime {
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

const defaultRuntime = new JiraDelegationRuntime();

export interface JiraDelegationDeps {
  readonly gate: Pick<ApprovalGate, 'admit'>;
  readonly owner: typeof jiraOwner;
  readonly siteOf: typeof jiraSiteOf;
  readonly triggers: typeof listTriggers;
  ledger(): Pick<IntegrationLedgerStore, 'apply' | 'record' | 'release'> | null;
  store(): Pick<JiraDelegationStore, 'get' | 'update'> | null;
  /** The home of an issue key, or why the trigger may not run it. */
  resolveProject(issueId: string, site: JiraSite): Promise<Project | 'prefix_conflict' | 'no_home'>;
  /** D-19: the dashboard page of an issue. */
  issueLink(issueId: string): string;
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
  readonly runtime: JiraDelegationRuntime;
}

/**
 * PAN-7807: one trigger serves every project that shares its prefix, and a ticket runs in its home.
 * The trigger must reach the Jira site of the prefix: the same key on another site is another ticket.
 */
async function homeForTrigger(issueId: string, { target, tracker }: JiraSite): Promise<Project | 'prefix_conflict' | 'no_home'> {
  const claimants = projectsForPrefix(extractPrefix(issueId) ?? '');
  if (!claimants.some(({ key }) => key === target.projectKey)) return 'prefix_conflict';
  if (claimants.length > 1) {
    const { createJiraTrackerForIssue } = await import('../../../lib/tracker/factory.js');
    try {
      if (createJiraTrackerForIssue(issueId).site !== tracker.site) return 'prefix_conflict';
    } catch {
      return 'prefix_conflict'; // The site of the prefix has no credentials, so it is not the one that just answered.
    }
  }
  const status = issueHomeStatus(issueId);
  return status.kind === 'home' ? status.project : 'no_home';
}

/** The deps the dashboard runs with; `issueLink` and `refresh` come from the boot (WI-9). */
export function jiraDelegationDeps(overrides: Pick<JiraDelegationDeps, 'issueLink' | 'refresh'>): JiraDelegationDeps {
  return {
    gate: approvalGate,
    owner: jiraOwner,
    siteOf: jiraSiteOf,
    triggers: listTriggers,
    ledger: currentIntegrationLedger,
    store: currentJiraDelegations,
    resolveProject: homeForTrigger,
    runningAgent: runningAgentOf,
    pendingQuestions: pendingQuestionsOf,
    answerQuestion: answerQuestionAsOperator,
    messageAgent: messageIssueAgent,
    workAgentAction,
    launch: launchIssueCommand,
    now: Date.now,
    newId: randomUUID,
    log: (line) => console.log(line),
    runtime: defaultRuntime,
    ...overrides,
  };
}

/** What Jira proved about the event (steps 2-4). */
interface Proven {
  readonly eventId: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly createdAt: number;
  /** null for a label start. */
  readonly command: JiraCommand | null;
}

type Proof = Proven | JiraReceipt;

/** The facts of one request. Plain data: a waiting request is stored with them. */
interface RequestFacts {
  readonly key: string;
  readonly site: string;
  /** The home of the ticket, else the trigger's project. */
  readonly projectKey: string;
  readonly issueId: string;
  readonly actor: { readonly id: string; readonly name: string };
  /** When the label change or the comment was made. */
  readonly madeAt: number;
  /** `label:<history id>` or `comment:<comment id>`. */
  readonly eventId: string;
}

/** A request that the gate has not seen yet. */
interface Asked extends RequestFacts {
  readonly deps: JiraDelegationDeps;
  readonly store: Pick<JiraDelegationStore, 'get' | 'update'>;
  readonly trigger: JiraSite;
}

/** One accepted request and everything its action needs. */
interface Request extends Asked {
  readonly passed: Passed;
  /** Who wrote it, when the owner approved it. */
  readonly writer?: ApprovedMessage['writer'];
}

/** What a record needs to know of a request. */
type Noted = Omit<Asked, 'trigger'>;

/** A request as the gate keeps it. */
export interface JiraWaiting extends RequestFacts {
  readonly target: JiraTriggerTarget;
  /** To read the event again. */
  readonly delivery: JiraDelivery;
  /** null for a label start. */
  readonly command: JiraCommand | null;
}

type ActionResult = { readonly kind: 'done' | 'failed'; readonly outcome: string };

export async function delegateJira(site: JiraSite, delivery: JiraDelivery, deps: JiraDelegationDeps): Promise<JiraReceipt> {
  const deliveryId = deps.newId();
  const receipt = await asOutsideRequest(delivery.issue, () => receive(site, delivery, deliveryId, deps));
  const detail = 'reason' in receipt ? ` ${receipt.reason}` : 'outcome' in receipt ? ` ${receipt.outcome}` : '';
  deps.log(`[jira-agent] ${deliveryId} ${receipt.kind}${detail}`);
  return receipt;
}

async function receive(site: JiraSite, delivery: JiraDelivery, deliveryId: string, deps: JiraDelegationDeps): Promise<JiraReceipt> {
  const issueId = delivery.issue;
  const unproven = async (reason: string): Promise<JiraReceipt> => {
    // D-6: nothing runs and nothing reaches Jira; the ledger keeps an audit entry.
    await deps.ledger()?.apply({ ok: false, code: 'unrecognized_event', deliveryId }, deps.now()).catch(() => undefined);
    return { kind: 'unproven', reason, url: deps.issueLink(issueId) };
  };

  // 1. The trigger's own project prefix.
  if (issueId.slice(0, issueId.lastIndexOf('-')) !== site.prefix.toUpperCase()) return unproven('project_mismatch');

  // PAN-7850: the dashboard that is responsible for the issue answers it.
  if (!isIssueOurs(issueId)) return { kind: 'ignored', reason: 'elsewhere' };

  // 2-4. Read the event back from Jira and prove it.
  const proof = await prove(site, delivery, deps.now());
  if (!('eventId' in proof)) return proof.kind === 'unproven' ? unproven(proof.reason) : proof;

  // 5. Only the primary dashboard has the ledger and the records.
  const ledger = deps.ledger();
  const store = deps.store();
  if (ledger === null || store === null) return { kind: 'unavailable', reason: 'not_primary', retryAfterSeconds: RETRY_AUTH_SECONDS };

  // 6. The command, built from what Jira said.
  const jiraSite = site.tracker.site;
  const key = jiraDelegationKey(jiraSite, issueId);
  const home = await deps.resolveProject(issueId, site);
  const projectKey = typeof home === 'string' ? site.target.projectKey : home.projectKey;
  const command = commandOf(proof, jiraSite, projectKey, issueId, deliveryId, deps.now());

  // 7. Disposition.
  const dashboardNote: JiraNote | null =
    typeof home === 'string'
      ? home
      : !site.target.allowedActors.some((actor) => actor.id === proof.actorId)
        ? 'not_allowed'
        : proof.command?.kind === 'unsupported'
          ? 'unsupported'
          : null;
  const decoded: DelegationDecodeResult = { ok: true, command, disposition: dashboardNote ? 'dashboard' : 'run' };

  // 8. Claim the event.
  if ((await ledger.apply(decoded, deps.now())).length === 0) return { kind: 'duplicate' };

  const facts: RequestFacts = {
    key,
    site: jiraSite,
    projectKey,
    issueId,
    actor: { id: proof.actorId, name: proof.actorName },
    madeAt: proof.createdAt,
    eventId: proof.eventId,
  };
  const request: Asked = { ...facts, deps, store, trigger: site };

  // 9. Recorded, not run.
  if (dashboardNote) {
    await ledger
      .record({
        at: deps.now(),
        deliveryId,
        provider: 'jira',
        installationId: jiraSite,
        action: command.action === 'progress' ? 'steer' : command.action,
        disposition: 'dashboard',
        actorId: proof.actorId,
        subject: command.subject,
      })
      .catch(() => undefined);
    await inTurn(request, () => note(request, dashboardNote));
    deps.refresh(key);
    return { kind: 'failed', outcome: dashboardNote, issue: issueId };
  }

  // 10. Ask the gate, which tells the writer itself, and run it. One request per record at a time.
  const waiting: JiraWaiting = { ...facts, target: site.target, delivery, command: proof.command };
  const result = await inTurn(request, async (): Promise<ActionResult> => {
    const admission = await deps.gate.admit({
      door: 'jira',
      eventKey: delegationKey(command),
      payload: waiting,
      writer: facts.actor,
      owner: await deps.owner(jiraSite, site.tracker),
      read: () => written(request, waiting),
    });
    if (isPassed(admission)) return runCommand({ ...request, passed: admission }, proof.command);
    return 'waits' in admission ? { kind: 'done', outcome: 'waits' } : { kind: 'failed', outcome: admission.refused };
  });
  if (result === null) {
    // The entry, the record or the agent's state could not be read or written, and nothing was launched: free
    // the event, so the next delivery runs it.
    await ledger.release(delegationKey(command)).catch(() => undefined);
    return { kind: 'unavailable', reason: 'local_failure', retryAfterSeconds: RETRY_AUTH_SECONDS };
  }
  deps.refresh(key);
  return { ...result, issue: issueId };
}

/** Steps 2-4: what Jira says happened, or why it cannot be proven or read. */
async function prove(site: JiraSite, delivery: JiraDelivery, now: number): Promise<Proof> {
  let proven: Proof;
  try {
    proven = await readEvent(site, delivery);
  } catch (error) {
    if (error instanceof IssueNotFoundError) return { kind: 'unproven', reason: 'not_found', url: '' };
    if (error instanceof TrackerAuthError) return { kind: 'unavailable', reason: 'jira_auth', retryAfterSeconds: RETRY_AUTH_SECONDS };
    return { kind: 'unavailable', reason: 'jira_unavailable', retryAfterSeconds: RETRY_SECONDS };
  }
  if (!('eventId' in proven)) return proven;
  if (!proven.actorId) return { kind: 'unproven', reason: 'no_actor', url: '' };
  // A time that does not parse is never fresh.
  if (!Number.isFinite(proven.createdAt) || now - proven.createdAt > INBOX_MAX_AGE_MS) return { kind: 'unproven', reason: 'stale', url: '' };
  return proven;
}

async function readEvent(site: JiraSite, delivery: JiraDelivery): Promise<Proof> {
  const { tracker, target } = site;
  if (delivery.event === 'label') {
    const issue = await Effect.runPromise(tracker.getDelegationIssue(delivery.issue));
    if (issue.key.toUpperCase() !== delivery.issue) return { kind: 'unproven', reason: 'moved', url: '' };
    const label = target.startLabel.toLowerCase();
    if (!issue.labels.some((value) => value.toLowerCase() === label)) return { kind: 'unproven', reason: 'no_label', url: '' };
    const change = issue.labelChanges.find((candidate) => candidate.added.some((value) => value.toLowerCase() === label));
    if (!change) return { kind: 'unproven', reason: 'no_label_change', url: '' };
    return {
      eventId: `label:${change.historyId}`,
      actorId: change.actorId ?? '',
      actorName: change.actorName,
      createdAt: Date.parse(change.createdAt),
      command: null,
    };
  }
  if (delivery.event === 'comment') {
    if (delivery.comment === null) return { kind: 'unproven', reason: 'not_found', url: '' };
    const comment = await Effect.runPromise(tracker.getCommentDetail(delivery.issue, delivery.comment));
    const command = parseJiraCommand(comment.body);
    if (command === null) return { kind: 'ignored' };
    if (comment.updateAuthorId !== null && comment.updateAuthorId !== comment.authorId) return { kind: 'unproven', reason: 'edited', url: '' };
    // FR-1: the issue's identity comes from Jira too. Jira answers a moved issue's old key.
    const issue = await Effect.runPromise(tracker.getDelegationIssue(delivery.issue));
    if (issue.key.toUpperCase() !== delivery.issue) return { kind: 'unproven', reason: 'moved', url: '' };
    return {
      eventId: `comment:${comment.id}`,
      actorId: comment.authorId ?? '',
      actorName: comment.author,
      createdAt: Date.parse(comment.createdAt),
      command,
    };
  }
  return { kind: 'unproven', reason: 'unsupported_event', url: '' };
}

function commandOf(proof: Proven, site: string, projectKey: string, issueId: string, deliveryId: string, now: number): DelegationCommand {
  const base = {
    v: 1 as const,
    provider: 'jira' as const,
    installationId: site,
    event: { id: proof.eventId, deliveryId, receivedAt: now },
    actorId: proof.actorId,
    project: projectKey,
    subject: { tracker: 'jira' as const, ref: issueId, url: `${site}/browse/${issueId}` },
    sessionId: jiraDelegationKey(site, issueId),
    replyTo: { kind: 'jira-issue' as const, site, issueKey: issueId },
  };
  const command = proof.command;
  if (command === null || command.kind === 'start') return { ...base, action: 'start' };
  if (command.kind === 'stop') return { ...base, action: 'stop' };
  const text = command.kind === 'reply' ? command.text : command.kind === 'unsupported' ? command.word : '';
  return { ...base, action: 'steer', text };
}

/** Runs `work` after every earlier request of the same record; null when it threw. */
async function inTurn<T>(request: Asked, work: () => Promise<T>): Promise<T | null> {
  let value: T | null = null;
  await request.deps.runtime.requests.run(request.key, async () => {
    value = await work();
  });
  return value;
}

/** A record for an issue that has none, or for its next run. */
function newRecord(request: Noted, createdAt: number): JiraDelegationRecord {
  const now = request.deps.now();
  return {
    key: request.key,
    site: request.site,
    projectKey: request.projectKey,
    issueId: request.issueId,
    runId: request.deps.newId(),
    runStartedAt: now,
    state: 'refused',
    note: null,
    requestedBy: request.actor,
    statusCommentId: null,
    statusHash: null,
    statusDirty: true,
    question: null,
    postedKeys: [],
    lastState: null,
    createdAt,
    updatedAt: now,
  };
}

/** Writes what the request led to. A running run stays `started`; any other record becomes `refused`. */
async function note(request: Asked, value: JiraNote): Promise<void> {
  const now = request.deps.now();
  await request.store.update(
    request.key,
    (current) => {
      const base = withoutLineOf(current ?? newRecord(request, now), jiraNameOf(request.actor));
      return { ...base, requestedBy: request.actor, state: base.state === 'started' ? 'started' : 'refused', note: value, statusDirty: true };
    },
    now,
  );
}

/** A status line of the approval gate. The note and the state of a run stay as they are. */
async function tellInStatus(request: Noted, text: string): Promise<void> {
  const now = request.deps.now();
  const writer = jiraNameOf(request.actor);
  await request.store.update(
    request.key,
    (current) => {
      const base = current !== null && goesOn(current, writer) ? current : newRecord(request, current?.createdAt ?? now);
      return { ...base, gateLines: withGateLine(base.gateLines, { writer, text, at: now }), statusDirty: true };
    },
    now,
  );
}

/** Nothing that a model reads may follow a message that the gate let through as `no-model`. */
function mustReachModel({ passed }: Request): void {
  if (passed.by === 'no-model') throw new Error('this request did not pass the approval gate');
}

/** Joins the issue's running run (keeping its start time), or opens a new one. Returns the run id. */
async function openRun(request: Request, value: JiraNote): Promise<string> {
  mustReachModel(request);
  const now = request.deps.now();
  const writer = jiraNameOf(request.actor);
  /** A comment that said a request waits goes on as the comment of the run. */
  const opened = (current: JiraDelegationRecord | null): JiraDelegationRecord => ({
    ...newRecord(request, current?.createdAt ?? now),
    ...(current !== null && goesOn(current, writer) && { runId: current.runId, statusCommentId: current.statusCommentId, gateLines: current.gateLines }),
    startedByOwner: request.passed.by === 'owner',
  });
  const record = await request.store.update(
    request.key,
    (current) => ({
      ...withoutLineOf(current?.state === 'started' ? current : opened(current), writer),
      requestedBy: request.actor,
      state: 'started',
      note: value,
      statusDirty: true,
    }),
    now,
  );
  return record!.runId;
}

type Project = { readonly projectKey: string; readonly projectPath: string };

async function runCommand(asked: Request, command: JiraCommand | null): Promise<ActionResult> {
  if (asked.deps.runtime.stopping.has(asked.key)) return { kind: 'failed', outcome: 'stopping' };
  // Asked again: an earlier request of this ticket may have taken a while.
  const project = await asked.deps.resolveProject(asked.issueId, asked.trigger);
  if (typeof project === 'string') {
    await note(asked, project);
    return { kind: 'failed', outcome: project };
  }
  const request = { ...asked, projectKey: project.projectKey };
  if (command === null || command.kind === 'start') return start(request, project);
  if (command.kind === 'stop') return stop(request, project);
  if (command.kind === 'reply') return replyTo(request, command.text);
  if (command.kind === 'usage') {
    await note(request, 'usage');
    return { kind: 'failed', outcome: 'usage' };
  }
  return { kind: 'failed', outcome: 'unsupported' };
}

/** The record's run when it is started and began before the request was made (FR-5), else null. */
async function currentRun(request: Pick<Request, 'store' | 'key' | 'madeAt'>): Promise<JiraDelegationRecord | null> {
  const run = await request.store.get(request.key);
  return run?.state === 'started' && request.madeAt >= run.runStartedAt ? run : null;
}

async function start(request: Request, project: Project): Promise<ActionResult> {
  const { deps, issueId } = request;
  const { inflight } = deps.runtime;
  const action = inflight.get(issueId) ? 'running' : await deps.workAgentAction(issueId);
  if (action === 'blocked') {
    await note(request, 'agent_blocked');
    return { kind: 'failed', outcome: 'agent_blocked' };
  }
  if (action === 'running') {
    // D-11: join the record's started run, or open one for an agent started elsewhere (the
    // dashboard). Nothing is launched. A started record whose agent is gone falls through and
    // starts or resumes the agent inside the same run, as factory-github.ts does.
    await openRun(request, 'already_running');
    return { kind: 'done', outcome: 'attached' };
  }

  const resume = action === 'resume';
  const runId = await openRun(request, resume ? 'resuming' : 'starting');
  let launched: LaunchedCommand;
  try {
    launched = await deps.launch(resume ? ['resume', issueId] : ['start', issueId, '--plan', 'auto'], { issueId, cwd: project.projectPath });
  } catch {
    await startFailed(request, runId).catch(() => undefined);
    return { kind: 'failed', outcome: 'launch_failed' };
  }
  const entry = inflight.track(issueId, launched.completion);
  deps.runtime.follow(launched.completion.catch(async () => {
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

async function stop(request: Request, project: Project): Promise<ActionResult> {
  const { deps, store, key, issueId } = request;
  const run = await currentRun(request);
  if (run === null) {
    await note(request, 'nothing_to_stop');
    return { kind: 'failed', outcome: 'nothing_to_stop' };
  }
  await note(request, 'stopping');
  deps.runtime.stopping.add(key);
  const startExit = deps.runtime.inflight.claimForStop(issueId);
  async function kill(): Promise<void> {
    if (startExit) await startExit;
    const launched = await deps.launch(['kill', issueId], { issueId, cwd: project.projectPath });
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

async function replyTo(request: Request, text: string): Promise<ActionResult> {
  const run = await currentRun(request);
  if (run === null) {
    await note(request, 'no_run');
    return { kind: 'failed', outcome: 'no_run' };
  }
  await request.store.update(request.key, (current) => (current ? { ...current, requestedBy: request.actor } : null), request.deps.now());
  queueReply(request, run.runId, text, request.deps.runtime.inflight.get(request.issueId));
  return { kind: 'done', outcome: 'reply_queued' };
}

/** One reply per agent at a time, after the issue's in-flight start; the record's note says how it went. */
function queueReply(request: Request, runId: string, text: string, launch: InflightStart | undefined): void {
  mustReachModel(request);
  const { deps, key, store, issueId } = request;
  deps.runtime.follow(deps.runtime.deliveries.run(issueId, async () => {
    if (launch) {
      await launch.completion;
      if (launch.stopping) return;
    }
    const run = await store.get(key);
    if (run?.runId !== runId || run.state !== 'started' || deps.runtime.stopping.has(key)) return;
    const outcome = await reply(request, run.question, text).catch(() => 'message_failed' as const);
    await store.update(key, (current) => {
      if (current?.runId !== runId || current.state !== 'started' || deps.runtime.stopping.has(key)) return null;
      const answered = outcome === 'answer_sent' && current.question?.toolId === run.question?.toolId;
      return { ...current, question: answered ? null : current.question, note: outcome, statusDirty: true };
    }, deps.now());
    deps.refresh(key);
  }));
}

async function reply(request: Request, posted: JiraDelegationRecord['question'], text: string): Promise<JiraNote> {
  const { deps, issueId } = request;
  const agentId = await deps.runningAgent(issueId);
  if (!agentId) return 'message_failed';
  if (posted && request.madeAt >= posted.postedAt) {
    const set = (await deps.pendingQuestions(agentId)).find((q) => q.toolId === posted.toolId);
    if (set && answerableFromTracker(set)) {
      const option = /^\d+$/.test(text) ? set.questions[0]?.options[Number(text) - 1] : undefined;
      const answer = answerFor(set, 0, option?.label ?? text);
      const { status = 200, body } = await deps.answerQuestion(agentId, { answers: [answer], toolUseId: set.toolId });
      if (status >= 200 && status < 300 && body['deliveryOk'] !== false) return 'answer_sent';
      if ((status !== 404 && status !== 409) || body['code'] === 'owned-by-other' || body['code'] === 'decision-busy') {
        return 'message_failed';
      }
    }
  }
  const envelope = buildTrackerTextEnvelope({ source: 'jira', kind: 'comment', text: text.slice(0, REPLY_MAX_CHARS) });
  const who = request.writer === undefined ? 'A person' : `${approvedWriter('Jira', request.writer)},`;
  const message = `${who} commented on the Jira issue ${issueId}. Their comment:\n${envelope}`;
  const result = await deliverOnce(deps.messageAgent, agentId, message, { caller: 'jira-reply', dedupKey: `jira:${request.eventId}` });
  return `message_${result}`;
}

/** What the owner reads: the words of a reply, or a sentence for a start. Null for what no model reads. */
function wordsOf(command: JiraCommand | null, { issueId, target }: Pick<JiraWaiting, 'issueId' | 'target'>): string | null {
  if (command === null) return `Start ${issueId} (label ${target.startLabel}).`;
  if (command.kind === 'start') return `Start ${issueId}.`;
  return command.kind === 'reply' ? command.text.slice(0, REPLY_MAX_CHARS) : null;
}

/** What the gate keeps of a request. A reply without a run gets a fixed answer only. */
async function written(request: Asked, waiting: JiraWaiting): Promise<WrittenMessage> {
  const text = wordsOf(waiting.command, waiting);
  if (text === null || (waiting.command?.kind === 'reply' && await currentRun(request) === null)) return NO_MODEL;
  const { issueId, projectKey, key } = waiting;
  return {
    target: { issueId, conversation: null, projectKey, projects: [] },
    place: { key: `${waiting.site}|${projectKey}`, label: issueId },
    threadKey: key,
    text,
  };
}

/** Jira at the approval gate. Everything is asked of Jira again when the owner decides (NFR-1). */
export function jiraDoor(deps: JiraDelegationDeps): GateDoor<JiraWaiting> {
  const storeNow = () => {
    const store = deps.store();
    if (store === null) throw new Error('the Jira records are not open');
    return store;
  };
  /** Null when the project, its credentials or its Jira site is another one now. */
  async function siteNow(waiting: JiraWaiting): Promise<JiraSite | null> {
    const site = await deps.siteOf(waiting.target);
    return 'tracker' in site && site.tracker.site === waiting.site ? site : null;
  }

  return {
    name: 'jira',
    account: ({ site }) => site,
    async tell(waiting, text) {
      await tellInStatus({ ...waiting, deps, store: storeNow() }, text);
      deps.refresh(waiting.key);
    },
    comments: ({ issueId, delivery }) =>
      delivery.event === 'comment' && delivery.comment !== null ? [trackerCommentRef('jira', issueId, delivery.comment)] : [],
    async allowed({ target, actor }) {
      return (await deps.triggers()).some(({ target: now }) =>
        now.kind === 'jira' && now.projectKey === target.projectKey && now.allowedActors.some(({ id }) => id === actor.id));
    },
    current: (waiting) => asOutsideRequest(waiting.issueId, async () => {
      const site = await siteNow(waiting);
      if (site === null) return 'unknown';
      let now: Proof;
      try {
        now = await readEvent(site, waiting.delivery);
      } catch (error) {
        if (error instanceof IssueNotFoundError && waiting.delivery.event === 'comment') return 'gone';
        throw error;
      }
      if (!('eventId' in now)) return now.kind === 'ignored' || (now.kind === 'unproven' && now.reason === 'no_label') ? 'gone' : 'unknown';
      // A label that was set again asks for the same.
      if (now.command === null) return 'same';
      const text = wordsOf(now.command, waiting);
      return text === null ? 'gone' : { text };
    }),
    // Only a reply carries words to the agent.
    fixedText: ({ command }) => command?.kind !== 'reply',
    async run(waiting, as, passed) {
      const { command, issueId } = waiting;
      const isReply = command?.kind === 'reply';
      if (!isReply && as.text !== wordsOf(command, waiting)) {
        return { ok: false, reason: 'A Jira start carries no text to the agent. Approve it unchanged, or decline it.' };
      }
      if (as.text.length > REPLY_MAX_CHARS) return { ok: false, reason: `A Jira message can have at most ${REPLY_MAX_CHARS} characters. Shorten it, then approve it.` };
      const store = storeNow();
      const trigger = await siteNow(waiting);
      if (trigger === null) return { ok: false, reason: 'Overdeck cannot reach the Jira site of this project now. Check the project and its Jira sign-in, then try again.' };
      const request: Request = { ...waiting, deps, store, trigger, passed, writer: as.writer };
      const result = await asOutsideRequest(issueId, () => inTurn(request, () => runCommand(request, isReply ? { kind: 'reply', text: as.text } : command)));
      deps.refresh(waiting.key);
      if (result === null) return { ok: false, reason: 'Overdeck could not read or write the state of the agent. Try again.' };
      if (result.kind === 'done') return { ok: true };
      if (result.outcome === 'stopping') return { ok: false, reason: 'The agent of this issue is being stopped. Try again in a moment.' };
      const outcome = result.outcome === 'launch_failed' ? 'start_failed' : (result.outcome as JiraNote);
      const text = jiraNoteText(outcome, issueId, jiraNameOf(waiting.actor));
      return { ok: true, nothingStarted: text.charAt(0).toUpperCase() + text.slice(1) };
    },
  };
}

/** What the trigger route and the inbox call for a Jira trigger. */
export interface JiraDelegationPort {
  deliver(target: JiraTriggerTarget, rawBody: Buffer): Promise<TriggerDeliveryResult>;
}

/** The trigger's site, built from the current projects.yaml; a status answer when it cannot be. */
export async function jiraSiteOf(target: JiraTriggerTarget): Promise<JiraSite | TriggerDeliveryResult> {
  const project = getProjectSync(target.projectKey);
  const prefix = project ? getIssuePrefix(project) : undefined;
  if (!project || project.tracker !== 'jira' || !prefix) return { status: 410, body: { error: 'target gone' } };
  try {
    const { createJiraTrackerForProject } = await import('../../../lib/tracker/factory.js');
    return { target, prefix: prefix.toUpperCase(), tracker: createJiraTrackerForProject(target.projectKey, project) };
  } catch {
    return { status: 503, body: { error: 'Jira is not available' }, retryAfterSeconds: RETRY_AUTH_SECONDS };
  }
}

/** One delivery to a Jira trigger, answered as the route and the inbox expect (WI-9 table). */
export async function deliverJira(
  target: JiraTriggerTarget,
  rawBody: Buffer,
  deps: JiraDelegationDeps,
  siteOf: (target: JiraTriggerTarget) => Promise<JiraSite | TriggerDeliveryResult> = jiraSiteOf,
): Promise<TriggerDeliveryResult> {
  const delivery = parseJiraDelivery(rawBody);
  if (delivery === null) return { status: 400, body: { error: 'invalid Jira delivery' } };
  const site = await siteOf(target);
  if ('status' in site) return site;
  const receipt = await delegateJira(site, delivery, deps);
  switch (receipt.kind) {
    case 'done':
    case 'failed':
      return { status: 202, body: { outcome: receipt.outcome, issue: receipt.issue } };
    case 'duplicate':
      return { status: 200, body: { duplicate: true } };
    case 'ignored':
      return { status: 200, body: { ignored: true } };
    case 'unproven':
      return { status: 202, body: { outcome: 'unproven', reason: receipt.reason, url: receipt.url } };
    case 'unavailable':
      return { status: 503, body: { error: 'Jira is not available' }, retryAfterSeconds: receipt.retryAfterSeconds };
  }
}

let port: JiraDelegationPort | null = null;
let mirror: JiraMirror | null = null;
let stopDoor: (() => void) | null = null;

/** Starts Jira delegation on the primary dashboard: the record store, the mirror and the port. */
export function startJiraDelegation(
  options: { readonly store?: JiraDelegationStore; readonly startMirror?: typeof startJiraMirror } = {},
): JiraDelegationPort {
  stopJiraDelegation();
  const store = options.store ?? new JiraDelegationStore();
  setJiraDelegations(store);
  const started = (options.startMirror ?? startJiraMirror)({
    store,
    issueLink: jiraIssueLink,
    // Passed in: the mirror importing this module would be a cycle.
    startInFlight: (issueId) => defaultRuntime.inflight.get(issueId) !== undefined,
  });
  mirror = started;
  const deps = jiraDelegationDeps({ issueLink: jiraIssueLink, refresh: (key) => void started.reconcileNow(key) });
  stopDoor = approvalGate.register(jiraDoor(deps));
  const next: JiraDelegationPort = { deliver: (target, rawBody) => deliverJira(target, rawBody, deps) };
  port = next;
  return next;
}

export function stopJiraDelegation(): void {
  stopDoor?.();
  stopDoor = null;
  mirror?.stop();
  mirror = null;
  port = null;
  setJiraDelegations(null);
}

/** The running port; null on a peer dashboard or before boot. */
export function currentJiraDelegation(): JiraDelegationPort | null {
  return port;
}
