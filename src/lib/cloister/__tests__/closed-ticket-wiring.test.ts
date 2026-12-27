/** PAN-7611: the production reads and writes for an issue that a merge closed. The feed is the real one. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActivityFeedFold } from '@overdeck/contracts';

const closed = { at: '2026-12-27T15:09:43Z', by: 7609 };
vi.mock('../verifying-on-main-listing.js', async (original) => ({
  ...(await original<object>()),
  listVerifyingOnMainIssues: async () => ['WEB-1', 'WEB-2'].flatMap((issueId) => [{ issueId, labels: [] }, { issueId, labels: [], closed }]),
}));
vi.mock('../closed-by-reference.js', async (original) => ({ ...(await original<object>()), listClosedByReferenceIssues: async () => [] }));
vi.mock('../../projects.js', async (original) => ({ ...(await original<object>()), resolveProjectFromIssueSync: () => ({ projectPath: '/repo', projectName: 'web' }) }));
vi.mock('../../tracker-utils.js', async (original) => ({ ...(await original<object>()), resolveGitHubIssue: (id: string) => ({ isGitHub: true, owner: 'o', repo: 'r', number: Number(id.slice(4)) }) }));
// WEB-2 spans projects.
vi.mock('../../lifecycle/close-out-gate.js', async (original) => ({ ...(await original<object>()), oneQuestionAnswers: ({ issueId }: { issueId: string }) => issueId === 'WEB-1' }));

const { setActivityEventStoreProvider } = await import('../../activity-logger.js');
const { productionAutoCloseOutDeps } = await import('../auto-close-out-deps.js');
const { closedTicketEntry } = await import('../closed-ticket-entry.js');

afterEach(() => { setActivityEventStoreProvider(null); });

describe('the wiring for closed issues (PAN-7611)', () => {
  it('leaves out a closed issue that spans projects, and keeps every open one', async () => {
    expect(await productionAutoCloseOutDeps().listCandidates()).toEqual([
      { issueId: 'WEB-1', labels: [] }, { issueId: 'WEB-1', labels: [], closed }, { issueId: 'WEB-2', labels: [] },
    ]);
  });

  it('puts one entry into Needs you, replaces it, and takes it out again', async () => {
    const feed = createActivityFeedFold();
    const store = { append: () => 1, appendAsync: async (event: unknown) => { feed.apply(event as never); return 1; } };
    setActivityEventStoreProvider(() => store as never);
    const { setClosedTicketEntry } = productionAutoCloseOutDeps();
    const needing = () => feed.rows().filter((row) => row.needsYou);

    expect(await setClosedTicketEntry('WEB-1', closedTicketEntry('WEB-1', 7609, 'this check did not pass: tests', true))).toBe(true);
    expect(needing()).toEqual([expect.objectContaining({ key: 'issue:WEB-1', summary: expect.stringContaining('If work is left, reopen it.') })]);
    await setClosedTicketEntry('WEB-1', closedTicketEntry('WEB-1', 7609, 'this check did not pass: review', true));
    expect(needing()).toEqual([expect.objectContaining({ summary: expect.stringContaining('review') })]);

    await setClosedTicketEntry('WEB-1', closedTicketEntry('WEB-1', 7609, 'pull request #9 of the issue is still open', false));
    expect(needing()).toEqual([]);
    await setClosedTicketEntry('WEB-1', closedTicketEntry('WEB-1', 7609, 'this check did not pass: tests', true));
    expect(needing()).toHaveLength(1);
    await setClosedTicketEntry('WEB-1', null);
    expect(feed.rows()).toEqual([]);
  });

  it('says that an entry was not stored while there is no store', async () => {
    expect(await productionAutoCloseOutDeps().setClosedTicketEntry('WEB-1', null)).toBe(false);
  });
});
