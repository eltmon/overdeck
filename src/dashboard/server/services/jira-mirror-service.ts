/**
 * The Jira mirror (PAN-6508 WI-8, D-3, D-12 to D-14), shaped like `github-mirror-service.ts`. The
 * primary dashboard reconciles one record after a request and every pending record each 30 s, on
 * one queue. For each record it builds the Jira tracker of the record's project from the current
 * `projects.yaml` and Jira trigger, and refuses a record whose project or Jira trigger is gone or
 * whose site is not its project's current site (D-3): nothing is read from or written to Jira for
 * it. Then it posts the first answerable question not yet posted, then the one result comment of
 * the run (ready to merge, or merged), and creates or edits the run's one status comment when its
 * text changed. Every comment is first looked for by its marker among the comments Overdeck's own
 * Jira account wrote, so a crash between a write and its record update never posts it twice
 * (D-13). Only the status comment is edited after it is posted; the edit notifies nobody (D-12).
 *
 * Failures: an edit that finds no comment forgets the comment id, so the next pass creates one; so
 * does an edit refused while the credentials work (401, 403, or the 400 Jira Cloud answers), because
 * a new Jira identity cannot edit the comment its predecessor wrote (PAN-6924 D-14). The next pass
 * looks for Overdeck's own marked comment first, so a 400 about the text never posts a second one;
 * a site that is disconnected, or has no credentials yet, also waits for the next tick;
 * a Jira or auth error keeps the record for the next tick; anything else refuses the record for
 * the rest of this process. Logs name the issue and the step only.
 */
import { createHash } from 'node:crypto';

import type { DerivedIssueState } from '@overdeck/contracts';
import { Effect } from 'effect';

import { TrackerError } from '../../../lib/errors.js';
import { extractPrefix } from '../../../lib/issue-id.js';
import { getProjectSync, projectsForPrefix } from '../../../lib/projects.js';
import { IssueNotFoundError, TrackerAuthError } from '../../../lib/tracker/interface.js';
import { showsQuestionsInSharedPlaces } from '../../../lib/integrations/outgoing-settings.js';
import type { JiraTracker } from '../../../lib/tracker/jira.js';
import { isJiraBadRequest } from '../../../lib/tracker/jira-api.js';
import { triggerDashboardPort } from '../../../lib/triggers/setup.js';
import { listTriggers } from '../../../lib/triggers/store.js';
import { getTrustedOrigins } from '../routes/origin-validation.js';
import { pendingQuestionsOf, runningAgentOf, workStartNoticeOf } from './delegation-agents.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import {
  dashboardIssueLink,
  jiraQuestionMarker,
  jiraQuestionShown,
  jiraResultMarker,
  jiraStatusMarker,
  renderQuestion,
  renderResult,
  renderStatus,
} from './jira-comments.js';
import type { JiraDelegationRecord as Run, JiraDelegationStore } from './jira-delegations.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { trackerGaveNoAnswer } from '../../../lib/tracker/missing-answer.js';

export const TICK_MS = 30_000;

/** What the mirror asks of a project's Jira. */
export type JiraMirrorTracker = Pick<JiraTracker, 'site' | 'currentUser' | 'addComment' | 'updateComment' | 'findCommentBy'>;

export interface JiraMirrorDeps {
  store: Pick<JiraDelegationStore, 'pending' | 'get' | 'update'>;
  /** The project's Jira tracker; null when the project or its Jira trigger is gone. */
  trackerFor?: (projectKey: string, issueId: string) => Promise<JiraMirrorTracker | null>;
  issueLink?: (issueId: string) => string;
  derivedState?: (id: string) => DerivedIssueState | null;
  runningAgent?: typeof runningAgentOf;
  pendingQuestions?: typeof pendingQuestionsOf;
  /** The owner wants questions in the issue too (PAN-8481). Default: the setting. */
  showsQuestions?: () => boolean;
  /** Whether a start or resume the intake launched has not exited (PAN-7729). */
  startInFlight?: (issueId: string) => boolean;
  workStartNotice?: typeof workStartNoticeOf;
  now?: () => number;
  log?: (line: string) => void;
}

export interface JiraMirror {
  reconcileNow(key?: string): Promise<void>;
  stop(): void;
}

/** D-19: the issue's dashboard page, from the trusted origins, DASHBOARD_URL, else this dashboard's own port. */
export function jiraIssueLink(issueId: string): string {
  const fallback = process.env['DASHBOARD_URL'] ?? `http://localhost:${triggerDashboardPort()}`;
  return dashboardIssueLink(issueId, getTrustedOrigins(), fallback);
}

/**
 * The tracker of a run: of its project while that is tracked in Jira and has a Jira trigger, else of
 * the project with the one trigger that serves the prefix they share (PAN-7807).
 */
export async function jiraMirrorTracker(projectKey: string, issueId: string): Promise<JiraMirrorTracker | null> {
  const triggered = (await listTriggers()).flatMap(({ target }) => (target.kind === 'jira' ? [target.projectKey] : []));
  const sharers = projectsForPrefix(extractPrefix(issueId) ?? '').map(({ key }) => key);
  const serving = triggered.includes(projectKey) ? projectKey : sharers.includes(projectKey) ? triggered.find((key) => sharers.includes(key)) : undefined;
  const project = serving === undefined ? null : getProjectSync(serving);
  if (serving === undefined || project?.tracker !== 'jira') return null;
  const { createJiraTrackerForProject } = await import('../../../lib/tracker/factory.js');
  return createJiraTrackerForProject(serving, project);
}

export function startJiraMirror(deps: JiraMirrorDeps): JiraMirror {
  const {
    store, trackerFor = jiraMirrorTracker, issueLink = jiraIssueLink, now = Date.now, log = console.log,
    derivedState = (id) => getSharedIssueService().getDerivedState(id),
    runningAgent = runningAgentOf, pendingQuestions = pendingQuestionsOf, showsQuestions = showsQuestionsInSharedPlaces,
    startInFlight = () => false, workStartNotice = workStartNoticeOf,
  } = deps;
  const refused = new WeakSet<Run>();
  let stopped = false;
  let queue = Promise.resolve();

  function refuse(run: Run, step: string): void {
    refused.add(run);
    log(`[jira-mirror] ${run.issueId} ${step} refused`);
  }

  /** False when Jira gave no answer: the rest of the pass waits for the next tick. */
  async function reconcile(initial: Run): Promise<boolean> {
    let run = initial;
    let op = 'read';
    let tracker: JiraMirrorTracker | null;
    try {
      tracker = await trackerFor(run.projectKey, run.issueId);
    } catch (error) {
      // A disconnected site can be reconnected, so its runs must not be dropped for the whole process.
      if (trackerGaveNoAnswer(error)) return false;
      if (!(error instanceof TrackerAuthError)) refuse(run, 'tracker');
      return true;
    }
    if (tracker === null || tracker.site !== run.site) {
      refuse(run, 'site');
      return true;
    }
    const jira = tracker;
    let ownId: string | null = null;

    // The store replaces a record on every write. A concurrent request owns the
    // new version and scheduled its own refresh, so never clear its dirty flag.
    async function save(change: Partial<Run>): Promise<boolean> {
      let saved = false;
      const next = await store.update(run.key, (current) => {
        if (current !== run) return null;
        saved = true;
        return { ...run, ...change };
      }, now());
      if (saved && next) run = next;
      return saved;
    }

    /** Finds the comment by its marker among Overdeck's own, else creates it; edits a found status. */
    async function post(body: string, marker: string, status = false): Promise<string> {
      ownId ??= (await Effect.runPromise(jira.currentUser())).id;
      const found = await Effect.runPromise(jira.findCommentBy(run.issueId, ownId, marker));
      if (found === null) return (await Effect.runPromise(jira.addComment(run.issueId, body))).id;
      if (status) await Effect.runPromise(jira.updateComment(run.issueId, found.id, body));
      return found.id;
    }

    async function credentialsWork(): Promise<boolean> {
      try {
        await Effect.runPromise(jira.currentUser());
        return true;
      } catch {
        return false;
      }
    }

    try {
      const id = run.state === 'started' ? run.issueId : null;
      let derived = id ? derivedState(id) : null;
      // A merged PR from a previous run can still be visible at startup.
      if (!run.lastState && (derived?.state === 'merged' || derived?.state === 'closed')) derived = null;
      const merged = derived?.state === 'merged' || (derived?.state === 'closed' && derived.pr?.merged === true);
      const finished = merged || derived?.state === 'closed';
      if (merged && derived) derived = { ...derived, state: 'merged' };
      const agent = id && !finished ? await runningAgent(id) : null;
      const questions = agent ? await pendingQuestions(agent) : [];
      if (stopped || await store.get(run.key) !== run) return true;
      const link = issueLink(run.issueId);

      const shows = showsQuestions();
      const question = questions.find((set) => jiraQuestionShown(run, set, shows) && !run.postedKeys.includes('q:' + set.toolId));
      if (question) {
        op = 'question';
        await post(renderQuestion(run, question, link), jiraQuestionMarker(question.toolId));
        if (!await save({
          question: { toolId: question.toolId, postedAt: now() },
          postedKeys: [...run.postedKeys, 'q:' + question.toolId],
        })) return true;
      }
      if ((merged || derived?.state === 'ready') && derived?.pr && !run.postedKeys.includes('result')) {
        op = 'result';
        await post(renderResult(run, derived.pr, merged), jiraResultMarker(run.runId));
        if (!await save({ postedKeys: [...run.postedKeys, 'result'] })) return true;
      }

      // PAN-7729: without an agent or a pull request, `working` may only mean that planning committed.
      const notice = id && !finished && !agent && !derived?.pr ? (startInFlight(id) ? 'starting' : workStartNotice(id)) : null;
      const facts = { derived, planning: agent?.startsWith('planning-') ?? false, questions, showsQuestions: shows, now: now(), notice };
      const body = renderStatus(run, facts, link);
      const statusHash = createHash('sha256').update(body).digest('hex');
      let statusCommentId = run.statusCommentId;
      const lastState = derived?.state ?? run.lastState;
      if (statusCommentId === null) {
        op = 'create';
        statusCommentId = await post(body, jiraStatusMarker(run.runId), true);
      } else if (run.statusHash !== statusHash) {
        op = 'edit';
        await Effect.runPromise(jira.updateComment(run.issueId, statusCommentId, body));
      } else if (!run.statusDirty && lastState === run.lastState && !finished) {
        return true;
      }
      await save({ statusCommentId, statusHash, statusDirty: false, lastState, state: finished ? 'finished' : run.state });
    } catch (error) {
      if (trackerGaveNoAnswer(error)) return false;
      if (op === 'edit' && error instanceof IssueNotFoundError) {
        await save({ statusCommentId: null, statusHash: null, statusDirty: true });
        return true;
      }
      if (op === 'edit' && (error instanceof TrackerAuthError || isJiraBadRequest(error)) && await credentialsWork()) {
        await save({ statusCommentId: null, statusHash: null, statusDirty: true });
        return true;
      }
      // Jira is down, rate limited or refusing the credentials: try again next tick.
      if (error instanceof TrackerError || error instanceof TrackerAuthError) return true;
      refuse(run, op);
    }
    return true;
  }

  async function pass(key?: string): Promise<void> {
    if (stopped) return;
    const pending = (await store.pending()).filter((run) => (!key || run.key === key) && !refused.has(run));
    // A site that gave no answer is asked once per pass, not once per run (PAN-7396).
    const resting = new Set<string>();
    for (const run of pending) {
      if (stopped) return;
      if (resting.has(run.site)) continue;
      if (!await reconcile(run)) resting.add(run.site);
    }
  }

  function reconcileNow(key?: string): Promise<void> {
    queue = queue.then(() => withNetworkLane('pulse', () => pass(key))).catch(() => log('[jira-mirror] - reconcile failed'));
    return queue;
  }

  const timer = setInterval(() => void reconcileNow(), TICK_MS);
  timer.unref();
  return {
    reconcileNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
