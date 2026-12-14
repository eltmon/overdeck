import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetTeamSocialForTests,
  appendTeamNote,
  emptyPrincipalState,
  findTeamNote,
  readTaskNotes,
  readTeamSocial,
  taskKey,
  teamNotesPath,
  teamSocialPath,
  updateTeamSocial,
  type TeamNote,
  type TeamSocialFile,
} from '../../../../src/lib/teams/team-social.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;

function note(overrides: Partial<Omit<TeamNote, 'v'>> = {}): Omit<TeamNote, 'v'> {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    clientNoteId: 'client-1',
    projectKey: 'alpha',
    issueId: 'PAN-1',
    author: 'member:user-a',
    authorLogin: 'octo-a',
    body: 'the migration looks risky',
    mentions: ['operator'],
    createdAt: '2026-12-14T12:00:00.000Z',
    ...overrides,
  };
}

function withFollow(current: TeamSocialFile): TeamSocialFile {
  const state = current.principals.operator ?? emptyPrincipalState();
  return { v: 1, principals: { ...current.principals, operator: { ...state, follows: { ...state.follows, 'alpha/PAN-1': '2026-12-14T12:00:00.000Z' } } } };
}

describe('team social store (PAN-6521 D-3)', () => {
  beforeEach(() => {
    _resetTeamSocialForTests();
    vi.mocked(rename).mockClear();
    testHome = mkdtempSync(join(tmpdir(), 'pan-6521-'));
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    rmSync(testHome, { recursive: true, force: true });
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
  });

  it('reads nothing with no files', async () => {
    expect(await readTaskNotes('alpha', 'PAN-1')).toEqual([]);
    expect(await findTeamNote('00000000-0000-4000-8000-000000000001')).toBeNull();
    expect(await readTeamSocial()).toEqual({ v: 1, principals: {} });
    expect(taskKey('alpha', 'pan-1')).toBe('alpha/PAN-1');
  });

  it('two concurrent appends with the same author and clientNoteId store one line; the second is a duplicate', async () => {
    const [first, second] = await Promise.all([
      appendTeamNote(note()),
      appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000002', body: 'retry' })),
    ]);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.note.id).toBe(first.note.id);
    expect(second.note.body).toBe('the migration looks risky');
    const lines = readFileSync(teamNotesPath(), 'utf8').split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(1);
    if (process.platform !== 'win32') expect(statSync(teamNotesPath()).mode & 0o777).toBe(0o600);
  });

  it('a different author with the same clientNoteId stores a second note; reads filter by task, oldest first', async () => {
    await appendTeamNote(note({ issueId: 'pan-1' }));
    await appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000002', author: 'operator', authorLogin: null }));
    await appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000003', clientNoteId: 'client-3', issueId: 'PAN-2' }));
    await appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000004', clientNoteId: 'client-4', projectKey: 'beta' }));
    const notes = await readTaskNotes('alpha', 'pan-1');
    expect(notes.map((stored) => stored.id)).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']);
    expect(notes[0]).toEqual({ v: 1, ...note() });
    expect((await findTeamNote('00000000-0000-4000-8000-000000000003'))?.issueId).toBe('PAN-2');
  });

  it('skips a final line torn mid-JSON, keeps the lines before it, and a later append starts a new line', async () => {
    await appendTeamNote(note());
    await appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000002', clientNoteId: 'client-2' }));
    appendFileSync(teamNotesPath(), '{"v":1,"id":"00000000-0000-4000-8000-0000000');
    expect((await readTaskNotes('alpha', 'PAN-1')).map((stored) => stored.clientNoteId)).toEqual(['client-1', 'client-2']);

    await appendTeamNote(note({ id: '00000000-0000-4000-8000-000000000003', clientNoteId: 'client-3' }));
    _resetTeamSocialForTests(); // a fresh process re-reads the file from disk
    expect((await readTaskNotes('alpha', 'PAN-1')).map((stored) => stored.clientNoteId)).toEqual(['client-1', 'client-2', 'client-3']);
  });

  it('refreshes the cached notes when the file changes outside this process', async () => {
    await appendTeamNote(note());
    expect(await readTaskNotes('alpha', 'PAN-1')).toHaveLength(1);
    appendFileSync(teamNotesPath(), `${JSON.stringify({ v: 1, ...note({ id: '00000000-0000-4000-8000-000000000009', clientNoteId: 'client-9' }) })}\n`);
    expect((await readTaskNotes('alpha', 'PAN-1')).map((stored) => stored.clientNoteId)).toEqual(['client-1', 'client-9']);
  });

  it('updateTeamSocial writes with mode 0600 and resolves with decide result', async () => {
    expect(await updateTeamSocial((current) => ({ next: withFollow(current), result: 'written' }))).toBe('written');
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
    const stored = await readTeamSocial();
    expect(stored.principals.operator?.follows).toEqual({ 'alpha/PAN-1': '2026-12-14T12:00:00.000Z' });
    if (process.platform !== 'win32') expect(statSync(teamSocialPath()).mode & 0o777).toBe(0o600);
  });

  it('a decide returning next: null leaves the file bytes unchanged', async () => {
    await updateTeamSocial((current) => ({ next: withFollow(current), result: undefined }));
    const before = readFileSync(teamSocialPath());
    vi.mocked(rename).mockClear();
    expect(await updateTeamSocial(() => ({ next: null, result: 'skipped' }))).toBe('skipped');
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
    expect(readFileSync(teamSocialPath()).equals(before)).toBe(true);
  });

  it('serializes concurrent updates so neither loses the other', async () => {
    await Promise.all([
      updateTeamSocial((current) => ({ next: withFollow(current), result: undefined })),
      updateTeamSocial((current) => {
        const state = current.principals['member:user-a'] ?? emptyPrincipalState();
        return { next: { v: 1, principals: { ...current.principals, 'member:user-a': { ...state, presenceOptIn: true } } }, result: undefined };
      }),
    ]);
    const stored = await readTeamSocial();
    expect(Object.keys(stored.principals).sort()).toEqual(['member:user-a', 'operator']);
  });

  it('a rename failure rejects, keeps the previous file and leaves no temp file; the next update succeeds', async () => {
    await updateTeamSocial((current) => ({ next: withFollow(current), result: undefined }));
    const before = readFileSync(teamSocialPath());
    vi.mocked(rename).mockRejectedValueOnce(new Error('disk full'));
    await expect(
      updateTeamSocial((current) => ({ next: { v: 1, principals: { ...current.principals, 'member:user-b': emptyPrincipalState() } }, result: undefined })),
    ).rejects.toThrow('disk full');
    expect(readFileSync(teamSocialPath()).equals(before)).toBe(true);
    expect(readdirSync(testHome).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    await updateTeamSocial((current) => ({ next: { v: 1, principals: { ...current.principals, 'member:user-b': emptyPrincipalState() } }, result: undefined }));
    expect(Object.keys((await readTeamSocial()).principals).sort()).toEqual(['member:user-b', 'operator']);
  });

  it.each([
    ['unparseable JSON', '{not json'],
    ['an unexpected shape', JSON.stringify({ v: 1, principals: { operator: { presenceOptIn: 'yes' } } })],
  ])('a corrupt team-social.json (%s) makes reads and updates reject naming the path and writes nothing', async (_label, content) => {
    writeFileSync(teamSocialPath(), content);
    await expect(readTeamSocial()).rejects.toThrow(teamSocialPath());
    const decide = vi.fn((current: TeamSocialFile) => ({ next: withFollow(current), result: undefined }));
    await expect(updateTeamSocial(decide)).rejects.toThrow(teamSocialPath());
    expect(decide).not.toHaveBeenCalled();
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
    expect(readFileSync(teamSocialPath(), 'utf8')).toBe(content);
  });
});
