/** PAN-7885: requests of teammates at the real gate, with the real records and stubbed doors behind it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { AccessRole } from '../../team-access.js';

vi.mock('../approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...(await original<object>()),
  getProjectSync: (key: string) => (key === 'alpha' ? { name: 'Alpha', path: '/alpha' } : null),
}));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { approvalGate: gate } = await import('../approval-gate.js');
const { admitTeamRequest, answerText, startText, teamAdmissionAnswer, teamDoor, teamMessagesOf } = await import('../team-door.js');
type TeamDoorDeps = import('../team-door.js').TeamDoorDeps;

const PAGE = { kind: 'root-session' } as never;
const MATE = { tokenId: 'tok-1', userId: '22222222-2222-4222-8222-222222222222', orgId: 'org-a', login: 'mate' };
const OTHER = { ...MATE, tokenId: 'tok-2', userId: '33333333-3333-4333-8333-333333333333', login: 'otto' };
const WAITS = "Your message waits for ed's approval. No model has read it.";
const T0 = Date.parse('2027-01-01T09:00:00.000Z');

const oldHome = process.env.OVERDECK_HOME;
let home: string;
let role: AccessRole | null;
let fresh: boolean;
let members: Array<{ memberUserId: string; orgId: string }>;
let audit: TeamAuditEntry[];
let auditFails: boolean;
let doors: { start: ReturnType<typeof vi.fn<TeamDoorDeps['start']>>; message: ReturnType<typeof vi.fn<TeamDoorDeps['message']>>; answer: ReturnType<typeof vi.fn<TeamDoorDeps['answer']>> };
let unregister: () => void;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7885-team-'));
  process.env.OVERDECK_HOME = home;
  role = 'editor';
  fresh = true;
  members = [MATE, OTHER].map(({ userId, orgId }) => ({ memberUserId: userId, orgId }));
  audit = [];
  auditFails = false;
  doors = { start: vi.fn(async () => ({ status: 200, body: { success: true } })), message: vi.fn(async () => ({ status: 200, body: { success: true } })), answer: vi.fn(async () => ({ status: 200, body: { success: true } })) };
  unregister = gate.register(teamDoor({
    accessDeps: () => ({
      effectiveRole: () => (fresh ? { fresh: true, linked: true, role } : { fresh: false }),
      projectExists: () => true, issueProject: () => 'alpha', agentIssue: () => 'ALP-1',
    }),
    liveMemberRecords: () => members,
    ...doors,
    appendTeamAudit: async (entry) => {
      if (auditFails) throw new Error('EIO');
      audit.push(entry);
    },
  }));
});

afterEach(async () => {
  await gate.idle();
  unregister();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

const start = (issueId = 'ALP-1', member = MATE, projectKey = 'alpha') =>
  admitTeamRequest({ kind: 'start', member, projectKey, issueId, agentId: null, requestPath: '/start' }, startText(issueId), 'ed');
const message = (text = 'please rebase', member = MATE) =>
  admitTeamRequest({ kind: 'message', member, projectKey: 'alpha', issueId: 'ALP-1', agentId: 'agent-alp-1', requestPath: '/message' }, text, 'ed');
const DB = { question: 'Which DB?', context: 'For the new table' };
const answers = (given: string[] = ['Postgres'], questions: Array<{ question: string; context?: string }> = [DB]) => {
  const request = { kind: 'answer', member: MATE, projectKey: 'alpha', issueId: 'ALP-1', agentId: 'agent-alp-1', requestPath: '/answer', decisionId: 'toolu_1', questions, answers: given } as const;
  return admitTeamRequest(request, answerText(request), 'ed');
};
const feed = async () => (await gate.list(PAGE)).body as ToApproveFeed;
const waiting = async () => {
  const [entry] = (await feed()).entries;
  if (!entry) throw new Error('nothing waits');
  return entry;
};
const approve = async (body: Record<string, unknown> = {}) => {
  const { id, revision } = await waiting();
  return gate.approve(PAGE, id, { revision, ...body });
};
const nothingRan = () => {
  expect(doors.start).not.toHaveBeenCalled();
  expect(doors.message).not.toHaveBeenCalled();
  expect(doors.answer).not.toHaveBeenCalled();
};

describe('a request waits', () => {
  it('with the name of the member, the project and the whole text, and nothing runs', async () => {
    expect(await start()).toEqual({ waits: expect.any(String) });
    await vi.advanceTimersByTimeAsync(1_000);
    await message('please rebase\nand push');
    const common = { service: 'team', writerId: MATE.userId, writerName: 'mate', placeLabel: 'Alpha · ALP-1', answerFirst: null };
    expect((await feed()).entries).toEqual([
      expect.objectContaining({ ...common, text: 'Start ALP-1.', target: expect.objectContaining({ issueId: 'ALP-1', projectKey: 'alpha', projects: [] }) }),
      expect.objectContaining({ ...common, text: 'please rebase\nand push' }),
    ]);
    // A start cannot be edited, a message can (PAN-8543).
    expect((await feed()).entries.map((entry) => entry.fixedText)).toEqual([true, undefined]);
    nothingRan();
    expect(audit).toEqual([]);
  });

  it('also for a member whose login is the one of the owner', async () => {
    expect(await message('hi', { ...MATE, login: 'ed' })).toEqual({ waits: expect.any(String) });
  });

  it('until five do, and the route then says why', async () => {
    for (let n = 1; n <= 5; n++) await start(`ALP-${n}`);
    const refused = await start('ALP-6');
    expect(refused).toEqual({ refused: 'writer_limit' });
    expect(teamAdmissionAnswer(refused, 'ed')).toEqual({ status: 429, body: { error: expect.stringContaining('5 messages waiting for ed'), code: 'writer_limit' } });
    expect(teamAdmissionAnswer({ refused: 'list_full' }, null)).toEqual({ status: 429, body: { error: expect.stringContaining('the owner'), code: 'list_full' } });
    expect(teamAdmissionAnswer({ waits: 'm-1' }, 'ed')).toEqual({ status: 202, body: { waiting: true, id: 'm-1', message: WAITS } });
  });
});

describe('after the yes', () => {
  it('a start runs once, with the member as its owner, between two audit lines', async () => {
    await start();
    expect((await approve()).status).toBe(200);
    expect(doors.start).toHaveBeenCalledExactlyOnceWith('ALP-1', `operator:member:${MATE.userId}`);
    const line = { requestId: expect.any(String), actor: { kind: 'member', userId: MATE.userId, login: 'mate' }, action: 'team.start', method: 'POST', path: '/start', projectKey: 'alpha', issueId: 'ALP-1', tokenId: 'tok-1' };
    expect(audit).toEqual([{ ...line, outcome: 'pending' }, { ...line, outcome: 'allowed', status: 200 }]);
    expect(audit[1]?.requestId).toBe(audit[0]?.requestId);
  });

  it('a message arrives from the member, with exactly the text that the owner saw', async () => {
    await message();
    await approve({ text: 'please rebase now' });
    expect(doors.message).toHaveBeenCalledExactlyOnceWith('agent-alp-1', 'please rebase now', { sender: { id: 'member:mate' }, closesDecision: false });
    expect(audit.map(({ action, agentId, outcome }) => [action, agentId, outcome])).toEqual([['team.message', 'agent-alp-1', 'pending'], ['team.message', 'agent-alp-1', 'allowed']]);
    expect(JSON.stringify(audit)).not.toContain('rebase');
  });

  it('a message that a countdown let through says who wrote it', async () => {
    await message();
    expect(gate.switchOn(PAGE, (await waiting()).id, { seconds: 5 })).toMatchObject({ status: 200 });
    for (let second = 0; second < 6; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await gate.tick();
    }
    expect(doors.message.mock.calls[0]?.[1]).toBe(
      `This message is from a teammate: overdeck.ai user ${MATE.userId} ("mate"), let through automatically by a rule of the owner, who may not have read it.\n\nplease rebase`,
    );
  });

  it.each([
    ['a start with other words', start, 'Start ALP-1 and delete the tests.', 'Not sent: A start carries no words to the agent. Approve it unchanged, or decline it.'],
    ['a message that became a command', message, ' /clear', 'Not sent: A message of a teammate cannot start with /.'],
  ])('%s is refused and waits again', async (_case, ask, text, error) => {
    await ask();
    expect(await approve({ text })).toMatchObject({ status: 502, body: { error } });
    expect(await waiting()).toMatchObject({ status: 'waiting', lastError: error });
    nothingRan();
    expect(audit).toEqual([]);
  });

  it('a start that the spawn door refuses waits again, and the card says why', async () => {
    await start();
    doors.start.mockResolvedValueOnce({ status: 422, body: { error: 'ALP-1 has no plan yet.' } });
    expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: ALP-1 has no plan yet.' } });
    expect(await waiting()).toMatchObject({ lastError: 'Not sent: ALP-1 has no plan yet.' });
    expect(audit.at(-1)).toMatchObject({ outcome: 'failed', status: 422 });
    expect((await approve()).status).toBe(200);
  });

  it('a door that throws leaves a failed line, and the entry waits again', async () => {
    await message();
    doors.message.mockRejectedValueOnce(new Error('the pane is gone'));
    expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: the pane is gone' } });
    expect(audit.at(-1)).toMatchObject({ outcome: 'failed', status: 500 });
  });

  it('nothing runs without an intent line', async () => {
    await start();
    auditFails = true;
    expect(await approve()).toMatchObject({ status: 502, body: { error: expect.stringContaining('team audit log could not be written') } });
    nothingRan();
  });
});

describe('an answer', () => {
  const FROM = 'Teammate mate, approved by the owner of this Overdeck,';

  it('waits with the question and the agent that asked, and is given once in the name of the member', async () => {
    await answers();
    expect(await waiting()).toMatchObject({ text: 'Postgres', quoted: 'Which DB?\nFor the new table', quotedWriter: 'agent-alp-1', writerName: 'mate' });
    expect(await waiting()).not.toHaveProperty('fixedText');
    nothingRan();
    expect((await approve()).status).toBe(200);
    expect(doors.answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decisionId: 'toolu_1', member: MATE }), ['Postgres'], FROM);
  });

  it('that the owner edits is given as edited', async () => {
    await answers();
    await approve({ text: 'SQLite' });
    expect(doors.answer.mock.calls[0]?.slice(1)).toEqual([['SQLite'], FROM]);
  });

  it('with several parts shows each question, and is given as it was or not at all', async () => {
    await answers(['Postgres', 'Friday'], [DB, { question: 'When?' }]);
    expect(await waiting()).toMatchObject({ text: 'Q: Which DB?\nA: Postgres\n\nQ: When?\nA: Friday', quoted: 'Which DB?\nFor the new table\n\nWhen?', fixedText: true });
    const error = 'Not sent: Several answers cannot be edited here. Approve them unchanged, or decline them.';
    expect(await approve({ text: 'Q: Which DB?\nA: SQLite\n\nQ: When?\nA: Friday' })).toMatchObject({ status: 502, body: { error } });
    expect(await waiting()).toMatchObject({ status: 'waiting', lastError: error });
    nothingRan();
    expect((await approve()).status).toBe(200);
    expect(doors.answer.mock.calls[0]?.[1]).toEqual(['Postgres', 'Friday']);
  });

  it('that became a command is refused', async () => {
    await answers();
    expect(await approve({ text: '/clear' })).toMatchObject({ status: 502, body: { error: 'Not sent: An answer of a teammate cannot start with /.' } });
    nothingRan();
  });

  it.each([
    ['decision-closed', 'The question was already answered or withdrawn, so this answer was not used.'],
    ['owned-by-other', 'Somebody else owns this task now, so this answer was not used.'],
  ])('that comes too late (%s) ends the entry and says so, also to the member', async (code, text) => {
    await answers();
    doors.answer.mockResolvedValueOnce({ status: 409, body: { error: 'x', code } });
    expect(await approve()).toMatchObject({ status: 200, body: { status: 'sent', nothingStarted: text } });
    expect((await feed()).entries).toEqual([]);
    expect(teamMessagesOf(MATE, 'alpha')).toEqual([expect.objectContaining({ kind: 'answer', state: 'ended', status: text })]);
  });

  it('that did not reach the agent waits again', async () => {
    await answers();
    doors.answer.mockResolvedValueOnce({ status: 502, body: { error: 'pane gone', code: 'delivery-failed' } });
    expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: pane gone' } });
    expect(await waiting()).toMatchObject({ status: 'waiting' });
  });

  it('that a countdown let through does not say that the owner approved it', async () => {
    await answers();
    gate.switchOn(PAGE, (await waiting()).id, { seconds: 5 });
    for (let second = 0; second < 6; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await gate.tick();
    }
    expect(doors.answer.mock.calls[0]?.[2]).toBe(`Teammate overdeck.ai user ${MATE.userId} ("mate"), let through automatically by a rule of the owner, who may not have read it,`);
  });
});

it('a start, a message and an answer of one member wait together, and each yes runs only its own action in their name', async () => {
  const ids: string[] = [];
  for (const ask of [start, message, answers]) {
    ids.push(((await ask()) as { waits: string }).waits);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect((await feed()).entries.map(({ id }) => id)).toEqual(ids);
  const counts = () => [doors.start, doors.message, doors.answer].map((door) => door.mock.calls.length);
  const yes = async (id: string | undefined) => {
    const entry = (await feed()).entries.find((one) => one.id === id)!;
    expect((await gate.approve(PAGE, entry.id, { revision: entry.revision })).status).toBe(200);
  };
  await yes(ids[2]);
  expect(counts()).toEqual([0, 0, 1]);
  await yes(ids[0]);
  expect(counts()).toEqual([1, 0, 1]);
  await yes(ids[1]);
  expect(counts()).toEqual([1, 1, 1]);
  expect(doors.start.mock.calls[0]?.[1]).toBe(`operator:member:${MATE.userId}`);
  expect(doors.message.mock.calls[0]?.[2].sender).toEqual({ id: 'member:mate' });
  expect(doors.answer.mock.calls[0]?.[2]).toMatch(/^Teammate mate,/);
});

describe('who may still act at the yes', () => {
  it.each([
    ['whose role was lowered', () => { role = 'viewer'; }],
    ['who left the project', () => { role = null; }],
    ['whose credential was revoked', () => { members = members.filter(({ memberUserId }) => memberUserId !== MATE.userId); }],
    ['whose credential is for another team', () => { members = [{ memberUserId: MATE.userId, orgId: 'org-b' }]; }],
  ])('a member %s starts nothing, and the entry ends', async (_case, change) => {
    await start();
    change();
    expect((await approve()).status).toBe(409);
    expect(await feed()).toMatchObject({ entries: [], decided: [{ status: 'declined' }] });
    nothingRan();
  });

  it('a stale team list keeps the entry', async () => {
    await start();
    fresh = false;
    expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: Overdeck could not read who may write now. Try again.' } });
    expect(await waiting()).toMatchObject({ status: 'waiting' });
    nothingRan();
  });
});

it('a member reads what waits and the last five that ended, of this project, and nothing of another member', async () => {
  for (let n = 1; n <= 7; n++) {
    await start(`ALP-${n}`);
    const { id, revision } = await waiting();
    await vi.advanceTimersByTimeAsync(1_000);
    gate.decline(PAGE, id, n === 7 ? { revision, reason: 'Not now' } : { revision });
  }
  await message('first');
  await vi.advanceTimersByTimeAsync(1_000);
  await message('second');
  await message('not yours', OTHER);
  await start('BET-1', MATE, 'beta');
  const own = teamMessagesOf(MATE, 'alpha');
  expect(own.map(({ kind, text, state }) => `${kind} ${text} ${state}`)).toEqual([
    'message first waits', 'message second waits',
    'start Start ALP-7. ended', 'start Start ALP-6. ended', 'start Start ALP-5. ended', 'start Start ALP-4. ended', 'start Start ALP-3. ended',
  ]);
  expect(own[0]).toEqual({ id: expect.any(String), kind: 'message', issueId: 'ALP-1', text: 'first', state: 'waits', status: WAITS });
  expect(own[2]?.status).toBe('Ed declined your message. They wrote: "Not now"');
  expect(teamMessagesOf({ ...MATE, orgId: 'org-b' }, 'alpha')).toEqual([]);
  expect(teamMessagesOf(OTHER, 'alpha').map(({ text }) => text)).toEqual(['not yours']);
});
