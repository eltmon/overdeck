/** PAN-8090: what counts as text of a private ticket, with a near miss for each rule, and how the ticket is read. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { writeLocalPlanSpec } from '../../xbrief/local-plan-store.js';
import { findTicketText, readTicketFacts, TicketUnreadableError, type TicketFacts, type TicketTextKind } from '../ticket-text.js';

const facts = (extra: Partial<TicketFacts> = {}): TicketFacts => ({
  issueId: 'ABC-12', number: 12, repository: 'o/hidden-tickets', titles: [TICKET.title],
  texts: [TICKET.body, TICKET.comments[0]!.body], ...extra,
});
const long = facts();
const short = facts({ titles: ['Dark mode'], texts: [] });

describe('findTicketText', () => {
  it.each<[string, TicketTextKind, string, TicketFacts, string]>([
    ['the title', 'message', 'fix: quokka LEDGER -- loses the "seventh" entry (ABC-12)', long, 'title'],
    ['the title over two lines', 'message', 'fix: store\n\nThe quokka ledger loses\nthe seventh entry today.', long, 'title'],
    ['a title with a type and the ID', 'message', 'fix(web): login page crashes', facts({ titles: ['ABC-12 fix: login page crashes'] }), 'title'],
    ['the title of the plan, when the ticket was renamed', 'message', 'feat: old name of it', facts({ titles: ['New name', 'Old name of it'] }), 'title'],
    ['a title with letters outside ASCII', 'message', 'fix: größe der übersicht stimmt nicht', facts({ titles: ['Größe der Übersicht stimmt nicht'] }), 'title'],
    ['a short title as the whole subject', 'message', 'feat(ui): dark mode ABC-12\n\nA switch.', short, 'title'],
    ['eight words of the body', 'message', 'fix: x\n\nthe Marmalade drawer on a rainy tuesday, the', long, '8 words'],
    ['eight words of an early comment', 'message', 'fix: saw the very same thing happen in their', long, '8 words'],
    ['a closing word and a number', 'message', 'fix: store\n\nCloses #99', long, 'closes'],
    ['a type that GitHub reads as a closing word', 'message', 'fix: #99 store', long, 'closes'],
    ['a closing word and the ID', 'message', 'feat: store\n\nResolves ABC-12', long, 'closes'],
    ['a closing word and a link', 'message', 'feat: store\n\nfixed: https://github.com/x/y/issues/1', long, 'closes'],
    ['a closing word and another repository', 'message', 'feat: store\n\nfixes x/y#1', long, 'closes'],
    ['the number of the ticket', 'message', 'feat: store (#12)', long, 'number'],
    ['the repository of the tickets', 'message', 'feat: see O/Hidden-Tickets', long, 'repository'],
    ['a link to the ticket', 'message', 'feat: https://github.com/o/hidden-tickets/issues/12', long, 'repository'],
    ['a link in an added line', 'added', '// git@github.com:o/hidden-tickets.git', long, 'repository'],
    ['an API address in an added line', 'added', 'gh api repos/o/hidden-tickets/issues', long, 'repository'],
    ['a title of five words in added lines', 'added', '/*\n * Quokka ledger loses\n * the seventh entry\n */', long, 'title'],
  ])('finds %s', (_name, kind, text, ticket, found) => {
    const answer = findTicketText(text, ticket, kind);
    expect(answer).toContain(found);
    expect(answer).not.toMatch(/hidden|quokka|marmalade|dark mode/i);
  });

  it.each<[string, TicketTextKind, string, TicketFacts]>([
    ['a part of the title', 'message', 'fix: the ledger keeps the seventh entry (ABC-12)', long],
    ['the title as a part of longer words', 'message', 'fix: xquokka ledger loses the seventh entrypoint', long],
    ['a short title inside a sentence', 'message', 'feat: colours for dark mode in charts', short],
    ['a short title in the body', 'message', 'feat: colours\n\nDark mode', short],
    ['seven words of the body', 'message', 'fix: x\n\nthe marmalade drawer on a rainy Tuesday', long],
    ['the ID after the type of a commit', 'message', 'fix: ABC-12 keep the last line\n\nItem: wi-1\nItem: wi-1.ac1', long],
    ['the ID alone', 'message', 'feat: keep the last line (ABC-12)', long],
    ['another number', 'message', 'feat: follow-up of #123 and x#12', long],
    ['a closing word without a target', 'message', 'feat: closes the drawer and fixes 12 tests', long],
    ['another repository with a longer name', 'message', 'feat: o/hidden-tickets-old and foo/o/hidden-tickets', long],
    ['a title of four words in added lines', 'added', '<Button>Export all open invoices</Button>', facts({ titles: ['Export all open invoices'] })],
    ['the body in added lines', 'added', TICKET.body, long],
    ['a closing word in added lines', 'added', '// fixes #99', long],
    ['anything, for a ticket without a title and a body', 'message', 'feat: store', facts({ titles: ['?'], texts: [''], repository: null, number: null })],
  ])('does not find %s', (_name, kind, text, ticket) => {
    expect(findTicketText(text, ticket, kind)).toBeNull();
  });
});

describe('readTicketFacts', () => {
  let number = 100;
  let repo: PrivateTicketRepo;
  const plan = (title: string) => writeLocalPlanSpec(repo.id, JSON.stringify({ plan: { title } }));

  beforeEach(() => {
    // Another ticket each time, because an answer is kept for a minute.
    repo = privateTicketRepo(`ABC-${++number}`);
    mocks.runGh.mockReset().mockImplementation(async () => ({ stdout: ticketJson() }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    repo.remove();
  });

  it('reads title, body and the comments from before the workspace, once for one push', async () => {
    const late = { body: 'Overdeck posted this report', createdAt: '2999-01-01T00:00:00Z' };
    mocks.runGh.mockResolvedValue({ stdout: ticketJson({ comments: [...TICKET.comments, late] }) });
    plan('Older title of the ticket');
    const read = await readTicketFacts(repo.id.toLowerCase(), repo.workspace);
    expect(read).toEqual({
      issueId: repo.id, number, repository: 'o/hidden-tickets',
      titles: [TICKET.title, 'Older title of the ticket'], texts: [TICKET.body, TICKET.comments[0]!.body],
    });
    await readTicketFacts(repo.id, repo.workspace);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(mocks.runGh.mock.calls[0]![0]).toEqual(['issue', 'view', String(number), '--repo', 'o/hidden-tickets', '--json', 'title,body,comments']);
  });

  it('has only the title of the plan when the ticket cannot be read, and throws without one', async () => {
    mocks.runGh.mockRejectedValue(new Error('offline'));
    await expect(readTicketFacts(repo.id, repo.workspace)).rejects.toBeInstanceOf(TicketUnreadableError);
    plan('Title in the plan');
    await expect(readTicketFacts(repo.id, repo.workspace)).resolves.toMatchObject({ titles: ['Title in the plan'], texts: [] });
  });

  it('reads nothing for a project with one repository', async () => {
    repo.register({ issues_repo: undefined });
    await expect(readTicketFacts(repo.id, repo.workspace)).resolves.toBeNull();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});
