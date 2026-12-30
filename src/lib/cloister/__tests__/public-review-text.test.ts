/** PAN-8090: what a review says on the pull request of a private ticket. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { writeLocalPlanSpec } from '../../xbrief/local-plan-store.js';
import { publicNotes, publicReviewText } from '../public-review-text.js';

const HEADING = '# Review CHANGES REQUESTED for ABC';
const CRITERION = 'Given a wet drawer, nothing is lost';
let number = 600;
let repo: PrivateTicketRepo;

beforeEach(() => {
  repo = privateTicketRepo(`ABC-${++number}`);
  writeLocalPlanSpec(repo.id, JSON.stringify({ plan: { title: TICKET.title, items: [{ id: 'a', title: 'Keep it', items: [{ id: 'a.ac1', title: CRITERION }] }] } }));
  mocks.runGh.mockReset().mockResolvedValue({ stdout: ticketJson() });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  repo.remove();
});

const review = (blockers: string[], notes?: string) => publicReviewText(repo.id, { heading: HEADING, blockers, notes }, repo.workspace);

describe('the review of a private ticket', () => {
  it('says the verdict, the headings and where the report is', async () => {
    expect(await review(['[correctness] It counts too much — `src/a.ts:12`', '[tests] No test — `src/b.ts`'], 'the top blocker')).toBe(
      `${HEADING}\n\n2 findings:\n\n- [correctness] It counts too much — \`src/a.ts:12\`\n- [tests] No test — \`src/b.ts\`\n\nThe report is in the workspace.`,
    );
  });

  it.each([
    ['the title of the ticket', `[requirements] ${TICKET.title} — \`src/a.ts:12\``, 'Finding in `src/a.ts`'],
    ['a whole criterion', `[requirements] "${CRITERION}" is not met — \`src/a.ts:12\``, 'Finding in `src/a.ts`'],
    ['the repository of the tickets, which looks like a file', '[requirements] See the ticket — `o/hidden-tickets`, `src/a.ts`', 'Finding in `src/a.ts`'],
    ['ticket text and no file', `[requirements] ${TICKET.title}`, 'Finding'],
  ])('keeps only the file of a finding with %s', async (_name, blocker, shown) => {
    expect(await review([blocker])).toBe(`${HEADING}\n\n1 finding:\n\n- ${shown}\n\nThe report is in the workspace.`);
  });

  it('knows a title of two words when it is all that the finding says', async () => {
    mocks.runGh.mockResolvedValue({ stdout: ticketJson({ title: 'Quokka ledger' }) });
    expect(await review(['[requirements] Quokka ledger — `src/a.ts`'])).toContain('- Finding in `src/a.ts`');
  });

  it('says a short criterion, which any finding can say', async () => {
    expect(await review(['[tests] Keep it — `src/a.ts`'])).toContain('- [tests] Keep it — `src/a.ts`');
  });

  it('has the notes when no finding was read', async () => {
    expect(await review([], 'the store drops a line')).toBe(`${HEADING}\n\nthe store drops a line\n\nThe report is in the workspace.`);
    expect(await review([], `about: ${TICKET.title}`)).toBe(`${HEADING}\n\nThe notes are in the workspace.\n\nThe report is in the workspace.`);
  });

  it.each<[string, () => void]>([
    ['the ticket', () => { writeLocalPlanSpec(repo.id, JSON.stringify({ plan: {} })); mocks.runGh.mockRejectedValue(new Error('offline')); }],
    ['the plan', () => writeLocalPlanSpec(repo.id, 'no json')],
  ])('has the verdict and the number of findings when %s cannot be read', async (_name, breakIt) => {
    breakIt();
    expect(await review(['[a] One — `src/a.ts`', '[b] Two — `src/b.ts`'], 'a note')).toBe(`${HEADING}\n\n2 findings.\n\nThe report is in the workspace.`);
    expect(await publicNotes(repo.id, 'a note', repo.workspace)).toBe('The notes are in the workspace.');
  });
});

describe('notes', () => {
  it('stay as they are without ticket text', async () => {
    expect(await publicNotes(repo.id, 'all good', repo.workspace)).toBe('all good');
    expect(await publicNotes(repo.id, undefined, repo.workspace)).toBeUndefined();
  });

  it.each([TICKET.title, CRITERION, 'fixes #1', 'the marmalade drawer on a rainy Tuesday the ledger forgets'])('are left out with %j', async (text) => {
    expect(await publicNotes(repo.id, `checked: ${text}`)).toBe('The notes are in the workspace.');
  });
});

it('leaves every other ticket alone, without a read', async () => {
  repo.register({ issues_repo: undefined });
  expect(await review([TICKET.title], TICKET.title)).toBeNull();
  expect(await publicNotes(repo.id, TICKET.title)).toBe(TICKET.title);
  expect(mocks.runGh).not.toHaveBeenCalled();
});
