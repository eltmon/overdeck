/**
 * PAN-7464: the messages that GitHub sends in the first 5 minutes of a start. Each changes the made-up GitHub first and is
 * then handed, signed, to the real receiver (`runWebhookHandler`), as the relay does.
 */
import { createHmac } from 'node:crypto';

import type { SimulatedCheck, SimulatedPr, SimulatedRepository } from '../../src/lib/github-state/__tests__/simulated-github.js';
import { FIRST, gitHubTime, MINUTE, OPEN_PRS, WEBHOOK_SECRET, type Issue, type StartWorld } from './github-start-world.js';

type Payload = Record<string, unknown>;
export interface SentMessage { event: string; status: number }

const ACTIONS = { slug: 'github-actions' };
export const [MERGED_PR, TESTED_PR, APPROVED_PR, PUSHED_PR] = OPEN_PRS as [number, number, number, number, number];
export const LABELLED_TICKET = 2;
export const NEW_HEAD = 'sha-902-b';

class Messages {
  readonly sent: SentMessage[] = [];
  readonly #repository: SimulatedRepository;
  #suite = 100;

  constructor(readonly world: StartWorld) {
    this.#repository = world.github.repositories.get(FIRST)!;
    world.onTicketWritten = (action, issue) => { setTimeout(() => { void this.#send('issues', { action, issue }); }, 1_000); };
  }

  async #send(event: string, payload: Payload): Promise<void> {
    const { runWebhookHandler } = await import('../../src/dashboard/server/routes/webhooks.js');
    const { Effect } = await import('effect');
    const body = JSON.stringify({ ...payload, repository: { id: 1, full_name: FIRST } });
    const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body, 'utf-8').digest('hex')}`;
    const { status } = await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature }));
    this.sent.push({ event, status });
  }

  #pr(number: number, change: Partial<SimulatedPr> = {}): Payload {
    const pr = Object.assign(this.world.github.pr(FIRST, number), change, { updatedAt: gitHubTime() });
    const { body } = this.world.github.answerRest(FIRST, `repos/${FIRST}/pulls/${number}`)!;
    return { ...body as Payload, html_url: `https://github.com/${FIRST}/pull/${number}`, mergeable: pr.mergeable ?? true, head: { ref: pr.branch, sha: pr.sha ?? `sha-${number}`, repo: { id: 1, full_name: FIRST } } };
  }

  #ticket(number: number, change: Partial<Issue>): Payload {
    const ticket = this.world.issues.get(FIRST)!.find((issue) => issue.number === number)!;
    Object.assign(ticket, change, { updatedAt: gitHubTime() });
    return this.world.restIssue(FIRST, ticket);
  }

  /** The check runs of one commit, one after the other, and the suite at the end. */
  async tests(sha: string, branch: string, names: readonly string[], pr: number | null): Promise<void> {
    const id = this.#suite += 1;
    const suite = { id, head_branch: branch, head_sha: sha, created_at: gitHubTime(), app: ACTIONS };
    const pull_requests = pr === null ? [] : [{ number: pr, head: { ref: branch, sha, repo: { id: 1 } } }];
    const checks: SimulatedCheck[] = this.#repository.checks[sha] = names.map((name, i) => ({ id: id * 100 + i, name, status: 'in_progress', conclusion: null }));
    const run = async (check: SimulatedCheck) => this.#send('check_run', { action: check.status === 'completed' ? 'completed' : 'created', check_run: {
      ...check, head_sha: sha, app: ACTIONS, started_at: suite.created_at, completed_at: check.status === 'completed' ? gitHubTime() : null, check_suite: suite, pull_requests,
    } });
    for (const check of checks) await run(check);
    for (const check of checks) {
      await this.pause(10_000);
      Object.assign(check, { status: 'completed', conclusion: 'success' });
      await run(check);
    }
    if (branch === 'main') this.#repository.head.rollup = 'SUCCESS';
    const ended = { status: 'completed', conclusion: 'success', updated_at: gitHubTime() };
    await this.#send('check_suite', { action: 'completed', check_suite: { ...suite, ...ended, pull_requests } });
    await this.#send('workflow_run', { action: 'completed', workflow_run: { ...suite, ...ended, id, check_suite_id: id, name: 'CI', path: '.github/workflows/ci.yml', event: pr === null ? 'push' : 'pull_request', html_url: `https://github.com/${FIRST}/actions/runs/${id}` } });
  }

  pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

  label = () => this.#send('issues', { action: 'labeled', issue: this.#ticket(LABELLED_TICKET, { labels: ['planned', 'performance'] }) });

  /** The merge, its push, its ticket and the test run of main. */
  async merge(): Promise<void> {
    const sha = 'main-merged';
    Object.assign(this.#repository, { head: { sha, rollup: 'PENDING' } });
    await this.#send('pull_request', { action: 'closed', pull_request: this.#pr(MERGED_PR, { state: 'merged' }) });
    await this.#send('push', { ref: 'refs/heads/main', after: sha });
    await this.#send('issues', { action: 'closed', issue: this.#ticket(MERGED_PR, { state: 'closed' }) });
    await this.tests(sha, 'main', ['build', 'test (1/2)', 'test (2/2)'], null);
  }

  approve = () => this.#send('pull_request_review', {
    action: 'submitted', review: { id: 1, state: 'approved', body: null, commit_id: `sha-${APPROVED_PR}`, author_association: 'MEMBER', user: { login: 'octo', type: 'User' }, submitted_at: gitHubTime() },
    pull_request: this.#pr(APPROVED_PR, { reviewDecision: 'APPROVED' }),
  });

  async push(): Promise<void> {
    await this.#send('pull_request', { action: 'synchronize', pull_request: this.#pr(PUSHED_PR, { sha: NEW_HEAD }) });
    await this.tests(NEW_HEAD, this.world.github.pr(FIRST, PUSHED_PR).branch!, ['test'], PUSHED_PR);
  }
}

/** Sends them by the clock of the start. Call it in the server. Returns what was sent so far, and the undo. */
export function sendMessages(world: StartWorld): { sent: SentMessage[]; stop: () => void } {
  const messages = new Messages(world);
  const at = (ms: number, send: () => Promise<void>) => setTimeout(() => { void send(); }, ms);
  const timers = [
    at(1, messages.label),
    at(MINUTE, () => messages.merge()),
    at(1.5 * MINUTE, () => messages.tests(`sha-${TESTED_PR}`, world.github.pr(FIRST, TESTED_PR).branch!, ['build', 'test'], TESTED_PR)),
    at(2.5 * MINUTE, messages.approve),
    // Just after the merge train board of that second: who goes first in one millisecond is up to the faked clock.
    at(3 * MINUTE + 1, () => messages.push()),
  ];
  return { sent: messages.sent, stop: () => {
    for (const timer of timers) clearTimeout(timer);
    world.onTicketWritten = null;
  } };
}
