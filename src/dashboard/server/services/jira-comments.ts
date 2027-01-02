/**
 * Jira comment texts and the Jira command parser (PAN-6508 WI-5, D-5, D-13, D-15, D-16, D-19).
 *
 * Pure functions only. `parseJiraCommand` reads a comment that starts with `/overdeck` or
 * `overdeck:`. The three renderers write the status comment (one per run, edited in place), a
 * question comment and the result comment. Every comment this feature writes starts with
 * `JIRA_COMMENT_PREFIX`, which the parser never matches, so Overdeck's own comments never act as
 * commands even when Overdeck writes with the operator's own Jira account (D-15). Jira Markdown has
 * no hidden comments, so each comment ends with a code-formatted marker line the mirror searches
 * for after a crash (D-13). Question and option text is redacted and cut to 1,500 characters,
 * because everyone who can see the issue can read it.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import type { PendingQuestion } from '../../../lib/agent-enrichment.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { answerableFromTracker, stalledStartText, NORMAL_REQUEST_NOTES, type WorkStartNotice } from './delegation-agents.js';
import type { JiraDelegationRecord as Run, JiraNote } from './jira-delegations.js';
import { isQuestionOverdue, WAITS_FOR_OPERATOR } from './question-places.js';

export const JIRA_COMMENT_PREFIX = '**[Overdeck]**';
const PUBLIC_TEXT_MAX = 1500;

/** D-5: the prefix of a command comment; `/overdeckfoo` is not one. */
const COMMAND = /^(?:\/overdeck(?=[\s:]|$):?|overdeck:)\s*/i;
const UNSUPPORTED_WORDS = new Set(['approve', 'approve plan', 'reject', 'reject plan', 'merge', 'deploy']);

export type JiraCommand =
  | { readonly kind: 'start' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'usage' }
  | { readonly kind: 'unsupported'; readonly word: string }
  | { readonly kind: 'reply'; readonly text: string };

/** A command comment's meaning, or null when the comment is not a command comment. */
export function parseJiraCommand(markdown: string): JiraCommand | null {
  const text = markdown.trim();
  const match = COMMAND.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length).trim();
  const word = rest.toLowerCase().replace(/\s+/g, ' ');
  if (word === '') return { kind: 'usage' };
  if (word === 'start') return { kind: 'start' };
  if (word === 'stop') return { kind: 'stop' };
  if (UNSUPPORTED_WORDS.has(word)) return { kind: 'unsupported', word };
  return { kind: 'reply', text: rest };
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.localhost');
}

/**
 * D-19: the issue page of the first trusted origin that is `https:` and not a local host, else of
 * `fallback` (DASHBOARD_URL, or this dashboard's own `http://localhost` address). The page needs sign-in.
 */
export function dashboardIssueLink(issueId: string, origins: readonly string[], fallback: string): string {
  for (const origin of origins) {
    const url = URL.parse(origin);
    if (url && url.protocol === 'https:' && !isLocalHost(url.hostname.toLowerCase())) return `${url.origin}/issues/${issueId}`;
  }
  const base = URL.parse(fallback)?.origin ?? fallback.replace(/\/+$/, '');
  return `${base}/issues/${issueId}`;
}

export function jiraStatusMarker(runId: string): string {
  return `Overdeck status ${runId}`;
}

export function jiraQuestionMarker(toolId: string): string {
  return `Overdeck question ${toolId}`;
}

export function jiraResultMarker(runId: string): string {
  return `Overdeck result ${runId}`;
}

const notes: Record<JiraNote, string> = {
  starting: 'starting the agent.',
  resuming: 'resuming the agent.',
  already_running: 'the agent is already running.',
  message_sent: 'sent to the agent.',
  answer_sent: 'answer sent to the agent.',
  message_saved: 'the agent could not take the message now, so it is saved in the Overdeck dashboard.',
  message_failed: 'the message did not reach the agent. Open the Overdeck dashboard.',
  nothing_to_stop: 'nothing started from Jira is running for {issue}, so nothing was stopped.',
  stopping: 'stopping the agent.',
  stopped: 'stopped. The workspace and branch are kept.',
  stop_failed: 'the agent could not be stopped. Stop it in the Overdeck dashboard.',
  start_failed: 'the agent did not start. Open the Overdeck dashboard to see why, then comment `/overdeck start`.',
  agent_blocked: 'the agent did not start. Open the Overdeck dashboard to see why, then comment `/overdeck start`.',
  not_allowed: '{who} is not on the list of Jira users who may act on this project, so nothing ran.',
  unsupported: 'plan approvals, merges and deploys happen in the Overdeck dashboard, so nothing ran.',
  usage: 'comment `/overdeck start`, `/overdeck stop`, or `/overdeck` and a message for the agent.',
  no_run: 'nothing started from Jira is running for {issue}. Comment `/overdeck start` to start it, or to join the agent that already runs.',
  prefix_conflict: 'another Overdeck project owns the issue key {issue}, so nothing ran.',
  no_home: '{issue} has no home project in Overdeck yet, so nothing ran. Choose one in Overdeck, then try again.',
};

const states: Partial<Record<DerivedIssueState['state'], string>> = {
  working: 'working',
  'in-review': 'in review',
  'changes-requested': 'making the changes review asked for',
  ready: 'ready to merge',
  merged: 'merged',
  closed: 'closed without a merge',
};

/** What the mirror knows about the run's issue and agent. */
export interface JiraStatusFacts {
  readonly derived: DerivedIssueState | null;
  readonly planning: boolean;
  readonly questions: readonly PendingQuestion[];
  /** The setting, and the time of this pass (PAN-8481). */
  readonly showsQuestions: boolean;
  readonly now: number;
  /** Why no work agent runs, or null when one does or the run is past its start. */
  readonly notice: WorkStartNotice | null;
}

function noteText(run: Run): string {
  if (!run.note) return '';
  return jiraNoteText(run.note, run.issueId, jiraNameOf(run.requestedBy));
}

/** One sentence without its capital letter. */
export function jiraNoteText(note: JiraNote, issueId: string, who: string): string {
  return notes[note].replace('{who}', who).replaceAll('{issue}', issueId);
}

export function jiraNameOf({ id, name }: Run['requestedBy']): string {
  return name || id;
}

/**
 * A question is for the owner, who sees it in Overdeck. It stands in the issue only when the setting says so (PAN-8481) and
 * the owner started the run (PAN-7892 D-5), or when it was posted before.
 */
export function jiraQuestionShown(run: Run, set: PendingQuestion, showsQuestions: boolean): boolean {
  return run.postedKeys.includes('q:' + set.toolId) || (showsQuestions && run.startedByOwner === true && answerableFromTracker(set));
}

function prLink(pr: { readonly number: number; readonly url: string }): string {
  return `[#${pr.number}](${pr.url})`;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The status comment: the run's state, its pull request, the last request's result and the link. */
export function renderStatus(run: Run, { derived, planning, questions, showsQuestions, now, notice }: JiraStatusFacts, link: string): string {
  const gateLines = run.gateLines ?? [];
  const note = noteText(run);
  const lines: string[] = [];
  if (run.state === 'started') {
    const stalled = notice && notice !== 'starting' ? stalledStartText(notice, 'Comment `/overdeck start`') : null;
    if (stalled) {
      lines.push(`${JIRA_COMMENT_PREFIX} ${run.issueId}: ${stalled.headline}`, '', `- ${stalled.bullet}`);
    } else {
      const state = planning ? 'planning' : (notice !== 'starting' && derived && states[derived.state]) || 'starting';
      lines.push(`${JIRA_COMMENT_PREFIX} is working on ${run.issueId}: ${state}.`, '');
    }
    if (derived?.pr) lines.push(`- Pull request: ${prLink(derived.pr)}`);
    if (derived?.attention === 'stuck') lines.push('- The run needs a person. Open it in Overdeck.');
    const shown = (set: PendingQuestion) => jiraQuestionShown(run, set, showsQuestions);
    if (questions.some(shown)) lines.push('- Waiting for an answer to the question below.');
    if (questions.some((set) => !shown(set) && isQuestionOverdue(Date.parse(set.timestamp), now))) lines.push(`- ${WAITS_FOR_OPERATOR}`);
    if (note && !NORMAL_REQUEST_NOTES.has(run.note!)) {
      lines.push(`- Last request (${jiraNameOf(run.requestedBy)}): ${note}`);
    }
  } else if (gateLines.length === 0) {
    lines.push(`${JIRA_COMMENT_PREFIX} ${run.issueId}: ${note ? sentence(note) : `${sentence(run.state)}.`}`);
  } else {
    // The gate line of the same person says it already.
    const said = note === '' || gateLines.some(({ writer }) => writer === jiraNameOf(run.requestedBy));
    lines.push(`${JIRA_COMMENT_PREFIX} ${run.issueId}:${said ? '' : ` ${sentence(note)}`}`, '');
  }
  for (const { writer, text } of gateLines) lines.push(`- ${publicText(`${writer}: ${text}`).replace(/\s+/g, ' ')}`);
  lines.push(
    '',
    `[Open ${run.issueId} in Overdeck](${link}). Stop with \`/overdeck stop\`, or write to the agent with \`/overdeck <message>\`.`,
    '',
    `\`${jiraStatusMarker(run.runId)}\``,
  );
  return lines.join('\n');
}

function publicText(text: string): string {
  return redactSensitiveText(text).slice(0, PUBLIC_TEXT_MAX);
}

/** A question comment for an answerable question set (D-16). It notifies the issue's watchers. */
export function renderQuestion(run: Run, set: PendingQuestion, link: string): string {
  const question = set.questions[0]!;
  const lines = [
    `${JIRA_COMMENT_PREFIX} The agent working on ${run.issueId} has a question:`,
    '',
    '> ' + publicText(question.question).replaceAll('\n', '\n> '),
    '',
  ];
  question.options.forEach((option, index) => lines.push(`${index + 1}. ${publicText(option.label)}`));
  lines.push(
    '',
    'Answer with a comment that starts with `/overdeck`, for example `/overdeck 1`. ' +
      `[Open ${run.issueId} in Overdeck](${link}) to answer there.`,
    '',
    `\`${jiraQuestionMarker(set.toolId)}\``,
  );
  return lines.join('\n');
}

/** The one result comment per run (D-14): ready to merge, or merged. */
export function renderResult(run: Run, pr: { readonly number: number; readonly url: string }, merged: boolean): string {
  const result = merged ? `done: ${prLink(pr)} was merged.` : `ready: ${prLink(pr)} passed review and checks and is ready to merge.`;
  return `${JIRA_COMMENT_PREFIX} ${run.issueId} is ${result}\n\n\`${jiraResultMarker(run.runId)}\``;
}
