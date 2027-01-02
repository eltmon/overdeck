/**
 * GitHub Issues mirror (PAN-6507). The primary dashboard reconciles one run after a
 * request and all pending runs every 30 seconds. Markers recover comments written
 * before a crash. Only the status comment changes after publication.
 */
import { createHash } from 'node:crypto';
import type { DerivedIssueState } from '@overdeck/contracts';

import type { PendingQuestion } from '../../../lib/agent-enrichment.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { resolveAppBotLogin } from '../../../lib/github-app.js';
import { createIssueComment, findAppIssueComment, GitHubIssueApiError, updateIssueComment } from '../../../lib/github-issue-comments.js';
import { showsQuestionsInSharedPlaces } from '../../../lib/integrations/outgoing-settings.js';
import { missingHomeForOutside } from '../../../lib/issue-home.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import {
  pendingQuestionsOf, runningAgentOf, stalledStartText, NORMAL_REQUEST_NOTES, workStartNoticeOf, type WorkStartNotice,
} from './delegation-agents.js';
import { githubAnswerable, githubStartInFlight } from './factory-github.js';
import { GITHUB_NOTE_TEXT, type GitHubDelegationRecord as Run, type GitHubDelegationStore } from './github-delegations.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { isQuestionOverdue, WAITS_FOR_OPERATOR } from './question-places.js';
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { isHostResting } from '../../../lib/network/outbound.js';

export const TICK_MS = 30_000;

export interface GitHubMirrorDeps {
  store: Pick<GitHubDelegationStore, 'pending' | 'get' | 'update'>;
  repositories?: () => Promise<readonly string[]>;
  botLogin?: typeof resolveAppBotLogin;
  dashboardUrl: string;
  derivedState?: (id: string) => DerivedIssueState | null;
  runningAgent?: typeof runningAgentOf;
  pendingQuestions?: typeof pendingQuestionsOf;
  /** The owner wants questions in the issue too (PAN-8481). Default: the setting. */
  showsQuestions?: () => boolean;
  /** Whether a start or resume the intake launched has not exited (PAN-7729). */
  startInFlight?: (issueId: string) => boolean;
  workStartNotice?: typeof workStartNoticeOf;
  /** PAN-7807: how to choose a project for an issue without a home, else null. */
  missingHome?: (issueId: string) => string | null;
  create?: typeof createIssueComment;
  edit?: typeof updateIssueComment;
  find?: typeof findAppIssueComment;
  now?: () => number;
  log?: (line: string) => void;
}

export interface GitHubMirror {
  reconcileNow(key?: string): Promise<void>;
  stop(): void;
}

const states: Partial<Record<DerivedIssueState['state'], string>> = {
  working: 'working',
  'in-review': 'in review',
  'changes-requested': 'making the changes review asked for',
  ready: 'ready to merge',
  merged: 'merged',
  closed: 'closed without a merge',
};

function dashboardLink(run: Run, base: string): string {
  const url = URL.parse(base);
  if (url && run.issueId && ['http:', 'https:'].includes(url.protocol)) {
    const host = url.hostname;
    if (run.isPrivate || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.localhost')) {
      return `[Open ${run.issueId} in Overdeck](${url.origin}/issues/${run.issueId})`;
    }
  }
  return 'Open this issue in the Overdeck dashboard.';
}

interface Facts {
  derived: DerivedIssueState | null;
  planning: boolean;
  questions: readonly PendingQuestion[];
  /** The setting, and the time of this pass (PAN-8481). */
  showsQuestions: boolean;
  now: number;
  /** Why no work agent runs, or null when one does or the run is past its start. */
  notice: WorkStartNotice | null;
  /** How to choose a home, for a run that was refused because the issue has none. */
  noHome?: string | null;
}

function prLink(pr: NonNullable<DerivedIssueState['pr']>): string {
  return `[#${pr.number}](${pr.url})`;
}

/**
 * A question is for the owner, who sees it in Overdeck. It stands in the issue only when the setting says so (PAN-8481) and
 * the owner started the run (PAN-7892 D-5), or when it was posted before.
 */
function questionShown(run: Run, set: PendingQuestion, showsQuestions: boolean): boolean {
  return run.postedKeys.includes('q:' + set.toolId) || (showsQuestions && run.startedByOwner === true && githubAnswerable(set));
}

export function renderStatus(run: Run, { derived, planning, questions, showsQuestions, now, notice, noHome }: Facts, slug: string, dashboardUrl: string): string {
  const who = run.requestedBy.replaceAll('@', '');
  const note = run.note === 'no_home' && noHome ? noHome : run.note ? GITHUB_NOTE_TEXT[run.note].replace('{who}', who) : '';
  const lines = [`<!-- overdeck:status:${run.runId} -->`];
  if (run.state === 'started') {
    const stalled = notice && notice !== 'starting' ? stalledStartText(notice, 'Mention `@' + slug + '` in a new comment') : null;
    if (stalled) {
      lines.push(`**Overdeck** ${run.issueId}: ${stalled.headline}`, '', `- ${stalled.bullet}`);
    } else {
      const state = planning ? 'planning' : (notice !== 'starting' && derived && states[derived.state]) || 'starting';
      lines.push(`**Overdeck** is working on ${run.issueId}: ${state}.`, '');
    }
    if (derived?.pr) lines.push(`- Pull request: ${prLink(derived.pr)}`);
    if (derived?.attention === 'stuck') lines.push('- The run needs a person. Open it in Overdeck.');
    const shown = (set: PendingQuestion) => questionShown(run, set, showsQuestions);
    if (questions.some(shown)) lines.push('- Waiting for an answer to the question below.');
    if (questions.some((set) => !shown(set) && isQuestionOverdue(Date.parse(set.timestamp), now))) lines.push(`- ${WAITS_FOR_OPERATOR}`);
    if (note && !NORMAL_REQUEST_NOTES.has(run.note!)) lines.push(`- Last request (${who}): ${note}`);
  } else if (!run.gateLines?.some(({ writer }) => writer === run.requestedBy)) {
    // The gate line of the same person says it already.
    lines.push(note);
  }
  for (const { writer, text } of run.gateLines ?? []) lines.push(`- ${publicText(`${writer}: ${text}`).replace(/\s+/g, ' ')}`);
  lines.push('', dashboardLink(run, dashboardUrl), '',
    'Write `@' + slug + '` and a message in a new comment to reach the agent, or `@' + slug + ' stop` to stop it.');
  return lines.join('\n');
}

function publicText(text: string): string {
  return redactSensitiveText(text).replaceAll('@', '@\u200b').slice(0, 1500);
}

export function renderQuestion(run: Run, set: PendingQuestion, slug: string): string {
  const question = set.questions[0]!;
  const lines = [
    `<!-- overdeck:question:${set.toolId} -->`,
    `@${run.requestedBy} the agent working on ${run.issueId} has a question:`, '',
    '> ' + publicText(question.question).replaceAll('\n', '\n> '), '',
  ];
  question.options.forEach((option, i) => lines.push(`${i + 1}. ${publicText(option.label)}`));
  lines.push('', 'Reply in a new comment with `@' + slug + '` and your answer.');
  return lines.join('\n');
}

export function renderResult(run: Run, pr: NonNullable<DerivedIssueState['pr']>, merged: boolean): string {
  const result = merged ? `done: ${prLink(pr)} was merged.` : `ready: ${prLink(pr)} passed review and checks and is ready to merge.`;
  return `<!-- overdeck:result:${run.runId} -->\n@${run.requestedBy} ${run.issueId} is ${result}`;
}

const GITHUB_API_HOST = 'api.github.com';

/**
 * PAN-7396: a pass asks GitHub only when a run has something to post. It is
 * `pulse`: what it posts was already decided, so low-data mode sends it, and
 * an unreachable GitHub gets one try per pass, not one per run.
 */
export function startGitHubMirror(deps: GitHubMirrorDeps): GitHubMirror {
  const {
    store, botLogin = resolveAppBotLogin, now = Date.now, log = console.log,
    repositories = async () => (await loadConfigNoMigration()).config.integrations.github.repositories,
    dashboardUrl,
    derivedState = (id) => getSharedIssueService().getDerivedState(id),
    runningAgent = runningAgentOf, pendingQuestions = pendingQuestionsOf, showsQuestions = showsQuestionsInSharedPlaces,
    startInFlight = githubStartInFlight, workStartNotice = workStartNoticeOf,
    missingHome = (issueId) => missingHomeForOutside(issueId)?.message ?? null,
    create = createIssueComment, edit = updateIssueComment, find = findAppIssueComment,
  } = deps;
  const refused = new WeakSet<Run>();
  let stopped = false;
  let queue = Promise.resolve();

  /** False when GitHub gave no answer: the rest of the pass waits for the next tick. */
  async function reconcile(initial: Run, login: string): Promise<boolean> {
    let run = initial;
    const [owner, repo] = run.repository.split('/') as [string, string];
    const slug = login.replace(/\[bot\]$/, '');
    let op = 'read';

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

    async function post(body: string, status = false): Promise<number> {
      const marker = body.slice(0, body.indexOf('\n'));
      const found = await find(owner, repo, run.number, marker, login);
      if (found === null) return create(owner, repo, run.number, body);
      if (status) await edit(owner, repo, found, body);
      return found;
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

      const shows = showsQuestions();
      const question = questions.find((set) => questionShown(run, set, shows) && !run.postedKeys.includes('q:' + set.toolId));
      if (question) {
        op = 'question';
        await post(renderQuestion(run, question, slug));
        if (!await save({
          question: { toolId: question.toolId, postedAt: now() },
          postedKeys: [...run.postedKeys, 'q:' + question.toolId],
        })) return true;
      }
      if ((merged || derived?.state === 'ready') && derived?.pr && !run.postedKeys.includes('result')) {
        op = 'result';
        await post(renderResult(run, derived.pr, merged));
        if (!await save({ postedKeys: [...run.postedKeys, 'result'] })) return true;
      }

      // PAN-7729: without an agent or a pull request, `working` may only mean that planning committed.
      const notice = id && !finished && !agent && !derived?.pr ? (startInFlight(id) ? 'starting' : workStartNotice(id)) : null;
      const facts = { derived, planning: agent?.startsWith('planning-') ?? false, questions, showsQuestions: shows, now: now(), notice, noHome: run.note === 'no_home' && run.issueId ? missingHome(run.issueId) : null };
      const body = renderStatus(run, facts, slug, dashboardUrl);
      const statusHash = createHash('sha256').update(body).digest('hex');
      let statusCommentId = run.statusCommentId;
      const lastState = derived?.state ?? run.lastState;
      if (statusCommentId === null) {
        op = 'create';
        statusCommentId = await post(body, true);
      } else if (run.statusHash !== statusHash) {
        op = 'edit';
        await edit(owner, repo, statusCommentId, body);
      } else if (!run.statusDirty && lastState === run.lastState && !finished) {
        return true;
      }
      await save({ statusCommentId, statusHash, statusDirty: false, lastState, state: finished ? 'finished' : run.state });
    } catch (error) {
      if (isNoAnswer(error)) return false;
      if (!(error instanceof GitHubIssueApiError) || error.kind === 'transient') return true;
      if (op === 'edit' && error.kind === 'not_found') {
        await save({ statusCommentId: null, statusHash: null, statusDirty: true });
        return true;
      }
      refused.add(run);
      log(`[github-mirror] ${run.issueId ?? '-'} ${op} refused`);
    }
    return true;
  }

  async function pass(key?: string): Promise<void> {
    if (stopped || isHostResting(GITHUB_API_HOST)) return;
    const pending = (await store.pending()).filter((run) => (!key || run.key === key) && !refused.has(run));
    if (!pending.length) return;
    const enabled = await repositories();
    const selected = pending.filter((run) => enabled.includes(run.repository));
    if (!selected.length) return;
    const login = await botLogin();
    if (!login) return;
    for (const run of selected) {
      if (stopped) return;
      // PAN-7796: a person waits for each of these comments, so the limit of a start does not hold them back.
      if (!await withGitHubEvent('issue-write', `${run.repository}#${run.number}`, () => reconcile(run, login))) return;
    }
  }

  function reconcileNow(key?: string): Promise<void> {
    queue = queue.then(() => withNetworkLane('pulse', () => pass(key))).catch(() => log('[github-mirror] - reconcile failed'));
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
