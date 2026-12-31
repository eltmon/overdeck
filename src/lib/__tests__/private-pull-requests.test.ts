/** PAN-8090: the two places that open a pull request without `pan done` give a private ticket nothing but its ID and the commit subjects. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));
vi.mock('../github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));
vi.mock('../overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));

import { ensurePRExists } from '../../dashboard/server/routes/workspaces/ensure-pr.js';
import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../tests/helpers/private-ticket-repo.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../tests/helpers/overdeck-test-db.js';
import { createReviewArtifactsForIssue } from '../review-artifacts.js';

const URL = 'https://github.com/o/code/pull/7';
let number = 900;
let repo: PrivateTicketRepo;
let odb: OverdeckTestDb;
let created: Array<{ title: string; body: string }>;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  repo = privateTicketRepo(`ABC-${++number}`);
  created = [];
  mocks.runGh.mockReset().mockImplementation(async (args: string[]) => {
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[0] === 'issue') return { stdout: ticketJson() };
    if (args[1] === 'create') {
      created.push({ title: flag('--title'), body: readFileSync(flag('--body-file'), 'utf8') });
      return { stdout: `${URL}\n` };
    }
    if (args[1] === 'view') throw Object.assign(new Error('gh'), { stderr: `no pull requests found for branch "${repo.branch}"` });
    return { stdout: '[]' };
  });
  repo.commit('fix: keep the last line');
  repo.git(repo.workspace, 'push', '-q', 'origin', repo.branch);
});
afterEach(() => {
  repo.remove();
  teardownOverdeckTestDb(odb);
});

const doors: Array<[string, () => Promise<unknown>]> = [
  ['the merge', () => ensurePRExists(repo.id, { cwd: repo.workspace, branchName: repo.branch, targetBranch: 'main', issueTitle: TICKET.title })],
  ['the review artifacts', () => createReviewArtifactsForIssue(repo.id, repo.workspace)],
];

it.each(doors)('%s opens it with the ID and the commit subjects', async (_door, open) => {
  expect(JSON.stringify(await open())).toContain(URL);
  expect(created).toEqual([{ title: `${repo.id}: fix: keep the last line`, body: `**Issue:** ${repo.id}\n\n- fix: keep the last line` }]);
});

it('the merge uses the title of the issue in a project with one repository', async () => {
  repo.register({ issues_repo: undefined });
  await doors[0]![1]();
  expect(created).toEqual([expect.objectContaining({ title: `${repo.id}: ${TICKET.title}` })]);
});
