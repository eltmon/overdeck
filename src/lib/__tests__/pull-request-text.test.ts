/** PAN-8090: title and text of the pull requests that Overdeck opens, for a private ticket and for every other issue. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), create: vi.fn(), read: vi.fn() }));
vi.mock('../overdeck/derived-issue-state.js', () => ({ readIssueFromTracker: mocks.read }));
vi.mock('../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));
vi.mock('../forge.js', async (original) => ({ ...(await original<object>()), getForgeAdapter: () => ({ forge: 'github', createReviewArtifact: mocks.create }) }));
vi.mock('../overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../tests/helpers/private-ticket-repo.js';
import { openOrUpdatePullRequests } from '../../cli/commands/done.js';
import { writeLocalPlanSpec } from '../xbrief/local-plan-store.js';
import { finishesIssue } from '../issue-pr-reference.js';
import { buildPullRequestText } from '../pull-request-text.js';

let number = 400;
let repo: PrivateTicketRepo;
const text = (extra: object = {}) => buildPullRequestText(repo.id, { workspacePath: repo.workspace, dir: repo.workspace, targetBranch: 'main', ...extra });

beforeEach(() => {
  repo = privateTicketRepo(`ABC-${++number}`);
  mocks.runGh.mockReset().mockResolvedValue({ stdout: ticketJson() });
  mocks.read.mockReset().mockResolvedValue({ open: true, labels: [] });
  mocks.create.mockReset().mockResolvedValue({ forge: 'github', created: true, url: 'https://github.com/o/code/pull/1' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  repo.remove();
});

describe('the closing line of a pull request (PAN-8472)', () => {
  const NOTES = '.overdeck/next-part.md';
  beforeEach(() => repo.register({ issues_repo: undefined }));
  const nextPart = (): void => {
    mkdirSync(join(repo.workspace, '.overdeck'), { recursive: true });
    writeFileSync(join(repo.workspace, NOTES), 'what is left\n');
  };

  it('closes a GitHub issue in the repository of its code', async () => {
    expect((await text()).body).toBe(`**Issue:** #${number}\n\nCloses #${number}`);
    expect(finishesIssue((await text()).body, repo.id)).toBe(true);
  });

  it('says "Part of" and closes nothing when the work agent wrote the next part, without asking the tracker', async () => {
    nextPart();
    mocks.read.mockResolvedValue(null);
    const { body } = await text();
    expect(body).toBe(`**Issue:** #${number}\n\nPart of #${number}`);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(finishesIssue(body, repo.id)).toBe(false);
  });

  it.each<[string, () => void]>([
    ['an epic', () => { mocks.read.mockResolvedValue({ open: true, labels: ['epic'] }); }],
    ['a tracker that does not answer', () => { mocks.read.mockResolvedValue(null); }],
    ['a ticket in Linear', () => repo.register({ issues_repo: undefined, tracker: 'linear' })],
  ])('has only the reference line for %s', async (_name, arrange) => {
    arrange();
    expect((await text()).body).toBe(`**Issue:** #${number}`);
  });

  it('has no closing line where another text stands for the issue', async () => {
    expect((await text({ issueRef: 'https://example.com/issues/1' })).body).toBe('**Issue:** https://example.com/issues/1');
  });
});

describe('the pull request of a private ticket', () => {
  beforeEach(() => {
    writeLocalPlanSpec(repo.id, JSON.stringify({ plan: { title: TICKET.title, items: [{ id: 'wi-1', title: 'A secret criterion', status: 'completed' }] } }));
  });

  it('has the ID and the subjects of the commits', async () => {
    repo.commit(`chore(plan): complete planning for ${repo.id}`);
    repo.commit('feat(store): keep the last line\n\nItem: wi-1');
    repo.commit('chore(workspace): plan artifacts');
    repo.mainMovesOn();
    repo.git(repo.workspace, 'fetch', '-q', 'origin');
    repo.git(repo.workspace, 'merge', '-q', '--no-edit', 'origin/main');
    repo.commit(`chore: pre-sync commit before sync with main (${repo.id})`);
    repo.commit('test(store): cover it');
    expect(await text()).toEqual({
      title: `${repo.id}: feat(store): keep the last line`,
      body: `**Issue:** ${repo.id}\n\n- feat(store): keep the last line\n- test(store): cover it`,
    });
  });

  it('leaves out a subject with ticket text, and what a caller knows of the ticket', async () => {
    repo.commit(`fix: ${TICKET.title}`);
    repo.commit('fix: #99 store');
    repo.commit('fix: keep the last line');
    const answer = await text({ title: TICKET.title, issueRef: 'https://github.com/o/hidden-tickets/issues/1' });
    expect(answer).toEqual({ title: `${repo.id}: fix: keep the last line`, body: `**Issue:** ${repo.id}\n\n- fix: keep the last line` });
  });

  it.each<[string, () => object | void]>([
    ['there is no commit', () => {}],
    ['git does not answer', () => ({ targetBranch: 'no-such-branch' })],
    ['there is no workspace', () => ({ workspacePath: null, dir: null })],
    ['the ticket cannot be read', () => {
      repo.commit('fix: store');
      repo.git(repo.workspace, 'status');
      writeLocalPlanSpec(repo.id, JSON.stringify({ plan: {} }));
      mocks.runGh.mockRejectedValue(new Error('offline'));
    }],
  ])('has only the ID when %s', async (_name, prepare) => {
    expect(await text(prepare() ?? {})).toEqual({ title: repo.id, body: `**Issue:** ${repo.id}` });
  });

  it('is what pan done opens', async () => {
    repo.commit('fix: keep the last line');
    await openOrUpdatePullRequests(repo.id, repo.workspace);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({ title: `${repo.id}: fix: keep the last line`, body: `**Issue:** ${repo.id}\n\n- fix: keep the last line`, sourceBranch: repo.branch });
    expect(JSON.stringify(mocks.create.mock.calls)).not.toMatch(/hidden|quokka|criterion/i);
  });
});

describe('the pull request of every other issue', () => {
  const plan = { plan: { title: 'Fix the board', items: [{ id: 'a', title: 'One', status: 'completed' }, { id: 'b', title: 'Two', status: 'pending' }] } };
  const body = (reference: string, closing = '') => `**Issue:** ${reference}${closing}\n\n## Acceptance Criteria\n\n- [x] One\n- [ ] Two`;
  let planPath: string;

  beforeEach(() => {
    repo.register({ issues_repo: undefined });
    repo.commit('fix: store');
    mkdirSync(join(repo.workspace, '.overdeck'), { recursive: true });
    planPath = join(repo.workspace, '.overdeck', 'spec.vbrief.json');
    writeFileSync(planPath, JSON.stringify(plan));
  });
  afterEach(() => expect(mocks.runGh).not.toHaveBeenCalled());

  it('has the title and the criteria of the plan', async () => {
    expect(await text({ planPath })).toEqual({ title: `${repo.id}: Fix the board`, body: body(`#${number}`, `\n\nCloses #${number}`) });
  });

  it('takes the title and the reference that the caller knows', async () => {
    expect(await text({ planPath, title: 'Other title', issueRef: 'https://x.test/1' })).toEqual({ title: `${repo.id}: Other title`, body: body('https://x.test/1') });
  });

  it('has the ID and the reference without a plan', async () => {
    writeFileSync(planPath, 'no json');
    expect(await text({ planPath })).toEqual({ title: repo.id, body: `**Issue:** #${number}\n\nCloses #${number}` });
    expect(await text({ workspacePath: null, dir: null, title: 'Known' })).toEqual({ title: `${repo.id}: Known`, body: `Automated PR for ${repo.id}` });
  });
});
