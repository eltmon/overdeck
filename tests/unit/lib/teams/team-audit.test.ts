/**
 * PAN-630 team-audit: the append-only team audit door. Lines get strictly
 * increasing `seq` in file order, a reopened door continues the sequence, reads
 * are newest first per project, a failed write rejects without using up a
 * number, and no line carries a credential or a body.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsControl = vi.hoisted(() => ({ failNextAppend: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    appendFile: (async (...args: Parameters<typeof actual.appendFile>) => {
      if (fsControl.failNextAppend) {
        fsControl.failNextAppend = false;
        throw Object.assign(new Error('EIO: disk failed'), { code: 'EIO' });
      }
      return actual.appendFile(...args);
    }) as typeof actual.appendFile,
  };
});

import { _resetTeamAuditForTests, appendTeamAudit, readTeamAudit, teamAuditPath, type TeamAuditEntry } from '../../../../src/lib/teams/team-audit.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

function entry(overrides: Partial<TeamAuditEntry> = {}): TeamAuditEntry {
  return {
    actor: { kind: 'member', userId: '0f8fad5b-d9cb-469f-a165-70867728950e', login: 'octo' },
    action: 'team.route',
    method: 'GET',
    path: '/api/issues',
    projectKey: 'alpha',
    outcome: 'denied',
    status: 403,
    reason: 'team-route-not-shared',
    ...overrides,
  };
}

async function fileLines(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(teamAuditPath(), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-630-team-audit-'));
  process.env.OVERDECK_HOME = home;
  fsControl.failNextAppend = false;
  _resetTeamAuditForTests();
});

afterEach(async () => {
  _resetTeamAuditForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('team audit log (PAN-630)', () => {
  // AC team-audit.ac1
  it('numbers three appends 1, 2, 3 in file order, and a reopened door continues at 4', async () => {
    await Promise.all([appendTeamAudit(entry({ action: 'a1' })), appendTeamAudit(entry({ action: 'a2' })), appendTeamAudit(entry({ action: 'a3' }))]);
    expect((await fileLines()).map((line) => [line.seq, line.action])).toEqual([[1, 'a1'], [2, 'a2'], [3, 'a3']]);

    _resetTeamAuditForTests();
    await appendTeamAudit(entry({ action: 'a4' }));
    const lines = await fileLines();
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3, 4]);
    expect(lines[3]).toMatchObject({ v: 1, action: 'a4', outcome: 'denied', status: 403, projectKey: 'alpha' });
    expect(typeof lines[3]!.at).toBe('string');
  });

  // AC team-audit.ac2
  it('reads only the asked project, newest first, at most limit lines', async () => {
    await appendTeamAudit(entry({ projectKey: 'alpha', action: 'first' }));
    await appendTeamAudit(entry({ projectKey: 'beta', action: 'other' }));
    await appendTeamAudit(entry({ projectKey: 'alpha', action: 'second' }));
    await appendTeamAudit(entry({ projectKey: 'alpha', action: 'third' }));

    expect((await readTeamAudit({ projectKey: 'alpha', limit: 10 })).map((line) => line.action)).toEqual(['third', 'second', 'first']);
    expect((await readTeamAudit({ projectKey: 'alpha', limit: 2 })).map((line) => line.seq)).toEqual([4, 3]);
    expect(await readTeamAudit({ projectKey: 'gamma', limit: 10 })).toEqual([]);
  });

  it('reads an absent log as empty', async () => {
    expect(await readTeamAudit({ limit: 10 })).toEqual([]);
  });

  // AC team-audit.ac3
  it('rejects when the line cannot be written, and the next append still gets the next seq', async () => {
    await appendTeamAudit(entry({ action: 'ok-1' }));
    fsControl.failNextAppend = true;
    await expect(appendTeamAudit(entry({ action: 'lost' }))).rejects.toThrow(/EIO/);
    await appendTeamAudit(entry({ action: 'ok-2' }));
    expect((await fileLines()).map((line) => [line.seq, line.action])).toEqual([[1, 'ok-1'], [2, 'ok-2']]);
  });

  // AC team-audit.ac3
  it('never writes a token, a pairing code or a request body', async () => {
    const token = `odk_${'a'.repeat(64)}`;
    const code = `odp_${'b'.repeat(64)}`;
    const leaky = {
      ...entry({ path: `/api/team/me?token=${token}`, reason: `presented ${code}`, action: `team.start ${token}` }),
      body: { message: 'secret message text', credential: code },
      message: 'secret message text',
      token,
    } as unknown as TeamAuditEntry;
    await appendTeamAudit(leaky);
    const raw = await readFile(teamAuditPath(), 'utf8');
    expect(raw).not.toContain('odk_');
    expect(raw).not.toContain('odp_');
    expect(raw).not.toContain('secret message text');
    expect(raw).not.toContain('"body"');
    expect((await fileLines())[0]).toMatchObject({ path: '/api/team/me', reason: 'presented [redacted]' });
  });
});

describe('team audit queue fields (PAN-6520 D-10)', () => {
  const MEMBER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

  // AC audit-fields.ac1
  it('stores decisionId, ownerRevision and newOwner with their shapes', async () => {
    await appendTeamAudit(entry({ action: 'queue.owner', decisionId: 'toolu_1', ownerRevision: 3, newOwner: `member:${MEMBER_ID}` }));
    await appendTeamAudit(entry({ action: 'queue.owner', ownerRevision: 0, newOwner: 'operator' }));
    await appendTeamAudit(entry({ action: 'queue.owner', newOwner: 'none' }));
    const lines = await fileLines();
    expect(lines[0]).toMatchObject({ decisionId: 'toolu_1', ownerRevision: 3, newOwner: `member:${MEMBER_ID}` });
    expect(lines[1]).toMatchObject({ ownerRevision: 0, newOwner: 'operator' });
    expect(lines[2]).toMatchObject({ newOwner: 'none' });
  });

  // AC audit-fields.ac2
  it('drops an ownerRevision that is negative or fractional and a newOwner of another shape', async () => {
    await appendTeamAudit(entry({ ownerRevision: -1, newOwner: 'admin' }));
    await appendTeamAudit(entry({ ownerRevision: 1.5, newOwner: 'member:octo' }));
    for (const line of await fileLines()) {
      expect(line).not.toHaveProperty('ownerRevision');
      expect(line).not.toHaveProperty('newOwner');
    }
  });

  // AC audit-fields.ac3
  it('scrubs a credential in decisionId', async () => {
    await appendTeamAudit(entry({ decisionId: `operator-decision:odk_${'a1'.repeat(32)}` }));
    const raw = await readFile(teamAuditPath(), 'utf8');
    expect(raw).not.toContain('odk_');
    expect((await fileLines())[0]!.decisionId).toBe('operator-decision:[redacted]');
  });

  // AC audit-fields.ac4
  it('an entry without the three fields keeps exactly the PAN-630 line shape', async () => {
    await appendTeamAudit(entry({ requestId: 'r1', issueId: 'PAN-1', agentId: 'agent-pan-1', tokenId: 'tok-1' }));
    expect(Object.keys((await fileLines())[0]!).sort()).toEqual(
      ['v', 'seq', 'at', 'requestId', 'actor', 'action', 'method', 'path', 'projectKey', 'issueId', 'agentId', 'tokenId', 'outcome', 'status', 'reason'].sort(),
    );
  });
});

describe('team audit note id (PAN-6521 D-15)', () => {
  const NOTE_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  // AC audit-note-id.ac1
  it('stores the noteId of a team.note line', async () => {
    await appendTeamAudit(entry({ action: 'team.note', method: 'POST', outcome: 'allowed', status: 200, reason: undefined, noteId: NOTE_ID }));
    expect((await fileLines())[0]).toMatchObject({ action: 'team.note', noteId: NOTE_ID });
  });

  // AC audit-note-id.ac2
  it('drops a noteId of another shape and an extra body property', async () => {
    await appendTeamAudit(entry({ action: 'team.note', noteId: 'not-a-uuid' }));
    await appendTeamAudit({ ...entry({ action: 'team.note', noteId: NOTE_ID }), body: 'the migration looks risky' } as TeamAuditEntry);
    const raw = await readFile(teamAuditPath(), 'utf8');
    expect(raw).not.toContain('the migration looks risky');
    const lines = await fileLines();
    expect(lines[0]).not.toHaveProperty('noteId');
    expect(lines[1]).not.toHaveProperty('body');
    expect(lines[1]!.noteId).toBe(NOTE_ID);
  });

  // AC audit-note-id.ac2
  it('an entry without noteId keeps exactly the PAN-6520 line shape', async () => {
    await appendTeamAudit(entry({ action: 'queue.owner', requestId: 'r1', issueId: 'PAN-1', decisionId: 'toolu_1', ownerRevision: 1, newOwner: 'operator' }));
    expect(Object.keys((await fileLines())[0]!).sort()).toEqual(
      ['v', 'seq', 'at', 'requestId', 'actor', 'action', 'method', 'path', 'projectKey', 'issueId', 'outcome', 'status', 'reason', 'decisionId', 'ownerRevision', 'newOwner'].sort(),
    );
  });
});
