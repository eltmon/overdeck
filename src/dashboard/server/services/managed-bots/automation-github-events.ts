/**
 * PAN-8192: reads a signed delivery of GitHub as an event for the rules of the managed bots. Everything here comes from the body,
 * which the signature covers; the name of the event is a header that nobody signs, so a body without the matching parts is no event.
 *
 * A branch counts only when it is in the repository of the event: a fork can call its own branch `main`.
 */
import type { ManagedBotRuleSubject } from '@overdeck/contracts';

import { isOwnRepository } from '../../../../lib/pr-head-repository.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';

type Json = Record<string, unknown>;

const object = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null);
const COMMIT = /^[0-9a-f]{40}$/;
const commit = (value: unknown): string | null => (typeof value === 'string' && COMMIT.test(value) ? value : null);
/** Only an address on GitHub is passed on as the one of the event. */
const address = (value: unknown): string | null => (typeof value === 'string' && /^https:\/\/github\.com\/[\w./#-]{1,300}$/.test(value) ? value : null);

/** Who sent it and from which repository, for any delivery of GitHub. */
export function gitHubSender(payload: unknown): { repository: string | null; actor: string | null } {
  const body = object(payload);
  return { repository: text(object(body?.['repository'])?.['full_name']), actor: text(object(body?.['sender'])?.['login']) };
}

interface Facts {
  readonly event: string;
  /** What tells this event from every other of its kind. */
  readonly key: readonly unknown[];
  readonly number?: number | null;
  readonly head?: string | null;
  readonly branch?: string | null;
  readonly url?: string | null;
  readonly part?: 'tickets';
  readonly text: readonly (string | null)[];
}

const PULL_REQUEST: Readonly<Record<string, string>> = { opened: 'opened', reopened: 'opened', synchronize: 'updated' };
const REVIEW: Readonly<Record<string, string>> = { approved: 'approved', changes_requested: 'changes-requested', commented: 'commented' };
const ISSUE: Readonly<Record<string, string>> = { opened: 'opened', reopened: 'opened', labeled: 'labeled', closed: 'closed' };
const FAILED: readonly unknown[] = ['failure', 'timed_out'];

function factsOf(eventType: string, body: Json): Facts | null {
  const action = text(body['action']);
  const ownBranch = (head: Json | null): string | null => (isOwnRepository(object(head?.['repo']), object(body['repository'])) ? text(head?.['ref']) : null);
  const ofPullRequest = (pr: Json) => {
    const head = object(pr['head']);
    return { number: count(pr['number']), head: commit(head?.['sha']), branch: ownBranch(head), url: address(pr['html_url']) };
  };
  const title = (of: Json): string | null => text(of['title']) && `Title: ${of['title'] as string}`;

  switch (eventType) {
    case 'pull_request': {
      const pr = object(body['pull_request']);
      const what = action === 'closed' ? (pr?.['merged'] === true ? 'merged' : 'closed') : PULL_REQUEST[action ?? ''];
      if (!pr || what === undefined) return null;
      return { event: `pull-request.${what}`, ...ofPullRequest(pr), key: [pr['number'], commit(object(pr['head'])?.['sha']), pr['updated_at']], text: [title(pr), what === 'opened' ? text(pr['body']) : null] };
    }
    case 'pull_request_review': {
      const [pr, review] = [object(body['pull_request']), object(body['review'])];
      const what = REVIEW[text(review?.['state'])?.toLowerCase() ?? ''];
      if (!pr || !review || action !== 'submitted' || what === undefined) return null;
      // A review is about the commit it was written for, which need not be the newest one.
      return { event: `review.${what}`, ...ofPullRequest(pr), head: commit(review['commit_id']) ?? ofPullRequest(pr).head, url: address(review['html_url']), key: [review['id']], text: [title(pr), text(review['body'])] };
    }
    case 'issue_comment': {
      const [issue, comment] = [object(body['issue']), object(body['comment'])];
      if (!issue || !comment || action !== 'created') return null;
      const isPullRequest = issue['pull_request'] !== undefined;
      return {
        event: isPullRequest ? 'pull-request.commented' : 'issue.commented', number: count(issue['number']), url: address(comment['html_url']), ...(isPullRequest ? {} : { part: 'tickets' as const }),
        key: [comment['id']], text: [title(issue), text(comment['body'])],
      };
    }
    case 'issues': {
      const issue = object(body['issue']);
      const what = ISSUE[action ?? ''];
      if (!issue || issue['pull_request'] !== undefined || what === undefined) return null;
      const label = text(object(body['label'])?.['name']);
      return {
        event: `issue.${what}`, number: count(issue['number']), url: address(issue['html_url']), part: 'tickets', key: [issue['number'], what, label, issue['updated_at']],
        text: [title(issue), what === 'labeled' && label ? `Label: ${label}` : null, what === 'opened' ? text(issue['body']) : null],
      };
    }
    case 'check_suite': {
      const suite = object(body['check_suite']);
      if (!suite || action !== 'completed' || !FAILED.includes(suite['conclusion'])) return null;
      const pr = Array.isArray(suite['pull_requests']) ? object(suite['pull_requests'][0]) : null;
      const app = text(object(suite['app'])?.['name']);
      // GitHub names no branch for a commit of a fork.
      return { event: 'check.failed', number: count(pr?.['number']), head: commit(suite['head_sha']), branch: text(suite['head_branch']), key: [suite['id'], suite['updated_at']], text: [app && `Checks of: ${app}`] };
    }
    case 'workflow_run': {
      const run = object(body['workflow_run']);
      const what = FAILED.includes(run?.['conclusion']) ? 'failed' : run?.['conclusion'] === 'success' ? 'succeeded' : null;
      if (!run || action !== 'completed' || what === null) return null;
      const pr = Array.isArray(run['pull_requests']) ? object(run['pull_requests'][0]) : null;
      return {
        event: `workflow.${what}`, number: count(pr?.['number']), head: commit(run['head_sha']), url: address(run['html_url']),
        branch: isOwnRepository(object(run['head_repository']), object(body['repository'])) ? text(run['head_branch']) : null,
        key: [run['id'], run['run_attempt']], text: [text(run['name']) && `Workflow: ${run['name'] as string}`],
      };
    }
    default: return null;
  }
}

/** Null when it is nothing a rule can wait for. */
export function gitHubRuleEvent(eventType: string, payload: unknown): ManagedBotIncomingEvent | null {
  const body = object(payload);
  const { repository, actor } = gitHubSender(payload);
  const facts = body && factsOf(eventType, body);
  if (!facts || repository === null) return null;
  const subject: ManagedBotRuleSubject = {
    event: facts.event, actor, ref: facts.number == null ? repository : `${repository}#${facts.number}`, branch: facts.branch ?? null, head: facts.head ?? null, url: facts.url ?? null,
  };
  return {
    source: 'github', key: JSON.stringify([repository.toLowerCase(), facts.event, ...facts.key]), subject, place: { repository, part: facts.part ?? 'code' },
    text: facts.text.filter((line) => line !== null).join('\n\n'),
  };
}
