/** PAN-8472: where a pull request's text may say "Closes #n". The registry is a real projects.yaml. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn(), members: vi.fn() }));
vi.mock('../overdeck/derived-issue-state.js', () => ({ readIssueFromTracker: mocks.read }));
vi.mock('../workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), hasRegisteredMembers: mocks.members }));

import { privateTicketRepo, type PrivateTicketRepo } from '../../../tests/helpers/private-ticket-repo.js';
import { closableIssueNumber, codeRepositoryIssueNumber } from '../closing-reference.js';
import type { ProjectConfig } from '../projects.js';

let number = 600;
let repo: PrivateTicketRepo;

/** One repository for the code and the tickets. */
const register = (extra: Partial<ProjectConfig> = {}): void => repo.register({ issues_repo: undefined, ...extra });

beforeEach(() => {
  repo = privateTicketRepo(`ABC-${++number}`);
  register();
  mocks.read.mockReset().mockResolvedValue({ open: true, labels: ['bug'] });
  mocks.members.mockReset().mockReturnValue(false);
});
afterEach(() => repo.remove());

describe('closableIssueNumber', () => {
  it('gives the number of a GitHub issue in the repository of its code', async () => {
    expect(await closableIssueNumber(repo.id)).toBe(number);
    expect(codeRepositoryIssueNumber(repo.id)).toBe(number);
  });

  it.each<[string, () => void]>([
    ['the issue is an epic', () => { mocks.read.mockResolvedValue({ open: true, labels: ['Epic'] }); }],
    ['the tracker does not answer', () => { mocks.read.mockResolvedValue(null); }],
    ['the tracker read fails', () => { mocks.read.mockRejectedValue(new Error('offline')); }],
    ['the tickets are in Linear', () => register({ tracker: 'linear' })],
    ['the tracker owns the status', () => register({ tracker: 'linear', status_owner: 'tracker' })],
    ['the ticket is in another repository than the code', () => repo.register()],
    ['the project has several repositories', () => register({ workspace: { repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] } as ProjectConfig['workspace'] })],
    ['the issue has member projects', () => { mocks.members.mockReturnValue(true); }],
    ['the membership cannot be read', () => { mocks.members.mockImplementation(() => { throw new Error('no record'); }); }],
  ])('gives nothing when %s', async (_name, arrange) => {
    arrange();
    expect(await closableIssueNumber(repo.id)).toBeNull();
  });

  it('gives nothing for an issue that no project claims', async () => {
    expect(await closableIssueNumber('ZZZ-1')).toBeNull();
    expect(codeRepositoryIssueNumber('ZZZ-1')).toBeNull();
  });
});
