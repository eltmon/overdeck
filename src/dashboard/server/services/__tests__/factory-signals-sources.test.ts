import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { ResolvedFeedbackSource } from '../../../../lib/cloister/factory-signals-model.js';
import { GitHubApiError } from '../../../../lib/errors.js';
import { TrackerAuthError, type Issue, type IssueTracker } from '../../../../lib/tracker/interface.js';
import {
  MAX_SOURCE_FILE_BYTES,
  parseFileSource,
  readSourceEntries,
  type SourceReadDeps,
} from '../factory-signals-sources.js';

function fileSource(path: string): ResolvedFeedbackSource {
  return { id: 'support-export', kind: 'file', label: 'support-export', valid: true, error: null, consent: 'per-item', path };
}

const githubSource: ResolvedFeedbackSource = {
  id: 'public-issues', kind: 'tracker', label: 'public-issues', valid: true, error: null, consent: 'source-terms',
  tracker: 'github', owner: 'acme', repo: 'app-feedback', trackerLabel: 'feedback',
};

function line(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

function fileDeps(content: string, size = Buffer.byteLength(content)): Partial<SourceReadDeps> & { readFile: ReturnType<typeof vi.fn>; stat: ReturnType<typeof vi.fn> } {
  return {
    stat: vi.fn(async () => ({ isFile: () => true, size })),
    readFile: vi.fn(async () => content),
    homedir: () => '/home/tester',
  };
}

function issue(n: number): Issue {
  return {
    id: `id-${n}`,
    ref: `#${n}`,
    title: `Title ${n}`,
    description: `Body ${n}`,
    state: 'open',
    labels: ['feedback'],
    url: `https://github.com/acme/app-feedback/issues/${n}`,
    tracker: 'github',
    createdAt: `2026-12-0${n}T00:00:00.000Z`,
    updatedAt: `2026-12-0${n}T00:00:00.000Z`,
  };
}

function fakeTracker(listIssues: IssueTracker['listIssues']): IssueTracker {
  return { name: 'github', listIssues } as unknown as IssueTracker;
}

describe('parseFileSource', () => {
  it('keeps valid lines in order and reports bad line numbers', () => {
    const content = [
      line({ id: 'a', text: 'First', created_at: '2026-12-01T10:00:00Z', url: 'https://support.test/a', consent: true }),
      '{not json',
      line({ id: 'b', text: 'Second' }),
      line({ text: 'No id' }),
      '',
      line({ id: 'c', text: 'Third', consent: false }),
    ].join('\n');
    const parsed = parseFileSource(content);
    expect(parsed.invalidLines).toEqual([2, 4]);
    expect(parsed.truncated).toBe(false);
    expect(parsed.entries).toEqual([
      { externalId: 'a', text: 'First', url: 'https://support.test/a', receivedAt: '2026-12-01T10:00:00.000Z', consent: true },
      { externalId: 'b', text: 'Second', url: null, receivedAt: null, consent: null },
      { externalId: 'c', text: 'Third', url: null, receivedAt: null, consent: false },
    ]);
  });

  it.each([
    ['an empty id', { id: '', text: 'x' }],
    ['a long id', { id: 'x'.repeat(129), text: 'x' }],
    ['no text', { id: 'a' }],
    ['a bad date', { id: 'a', text: 'x', created_at: 'yesterday' }],
    ['a non-http url', { id: 'a', text: 'x', url: 'javascript:alert(1)' }],
    ['a non-boolean consent', { id: 'a', text: 'x', consent: 'yes' }],
  ])('refuses %s', (_name, value) => {
    expect(parseFileSource(line(value))).toEqual({ entries: [], invalidLines: [1], truncated: false });
  });

  it('refuses an array line and a repeated id', () => {
    const parsed = parseFileSource(['[1]', line({ id: 'a', text: 'x' }), line({ id: 'a', text: 'y' })].join('\n'));
    expect(parsed.invalidLines).toEqual([1, 3]);
    expect(parsed.entries.map((entry) => entry.text)).toEqual(['x']);
  });

  it('cuts text to 20,000 characters', () => {
    const parsed = parseFileSource(line({ id: 'a', text: 'x'.repeat(25_000) }));
    expect(parsed.entries[0]?.text).toHaveLength(20_000);
  });

  it('keeps 200 of 250 entries and sets truncated', () => {
    const content = Array.from({ length: 250 }, (_, i) => line({ id: `e${i}`, text: `entry ${i}` })).join('\n');
    const parsed = parseFileSource(content);
    expect(parsed.entries).toHaveLength(200);
    expect(parsed.entries[199]?.externalId).toBe('e199');
    expect(parsed.truncated).toBe(true);
  });
});

describe('readSourceEntries for a file source', () => {
  it('refuses a file over 2 MiB without reading it', async () => {
    const deps = fileDeps('', 3 * 1024 * 1024);
    expect(await readSourceEntries(fileSource('/data/x.jsonl'), '/repo', deps)).toEqual({ status: 'unavailable', reason: 'source-too-large' });
    expect(deps.readFile).not.toHaveBeenCalled();
    expect(3 * 1024 * 1024).toBeGreaterThan(MAX_SOURCE_FILE_BYTES);
  });

  it('refuses a file that grew past 2 MiB after stat', async () => {
    const deps = { ...fileDeps('', 10), readFile: vi.fn(async () => null) };
    expect(await readSourceEntries(fileSource('/data/x.jsonl'), '/repo', deps)).toEqual({ status: 'unavailable', reason: 'source-too-large' });
  });

  it('reads at most one byte past the cap from a real file, and keeps a file exactly at the cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feedback-source-'));
    try {
      const exact = join(dir, 'exact.jsonl');
      const over = join(dir, 'over.jsonl');
      const line = `${JSON.stringify({ id: 'a', text: 'x' })}\n`;
      await writeFile(exact, line + ' '.repeat(MAX_SOURCE_FILE_BYTES - Buffer.byteLength(line)));
      await writeFile(over, line + ' '.repeat(MAX_SOURCE_FILE_BYTES - Buffer.byteLength(line) + 1));
      expect(await readSourceEntries(fileSource(exact), '/repo')).toMatchObject({ status: 'ok', entries: [{ externalId: 'a' }] });
      // stat reports the cap, as if the file grew after it: the bounded read still refuses it.
      const grew = { stat: vi.fn(async () => ({ isFile: () => true, size: 1 })) };
      expect(await readSourceEntries(fileSource(over), '/repo', grew)).toEqual({ status: 'unavailable', reason: 'source-too-large' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a directory', async () => {
    const deps = { ...fileDeps(''), stat: vi.fn(async () => ({ isFile: () => false, size: 10 })) };
    expect(await readSourceEntries(fileSource('/data'), '/repo', deps)).toEqual({ status: 'unavailable', reason: 'source-too-large' });
  });

  it('answers source-missing for ENOENT and source-unreadable for other errors', async () => {
    const missing = { ...fileDeps(''), stat: vi.fn(async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }) };
    expect(await readSourceEntries(fileSource('/data/x.jsonl'), '/repo', missing)).toEqual({ status: 'unavailable', reason: 'source-missing' });
    const denied = { ...fileDeps(''), stat: vi.fn(async () => { throw Object.assign(new Error('nope'), { code: 'EACCES' }); }) };
    expect(await readSourceEntries(fileSource('/data/x.jsonl'), '/repo', denied)).toEqual({ status: 'unavailable', reason: 'source-unreadable' });
    const unreadable = { ...fileDeps(''), readFile: vi.fn(async () => { throw new Error('io'); }) };
    expect(await readSourceEntries(fileSource('/data/x.jsonl'), '/repo', unreadable)).toEqual({ status: 'unavailable', reason: 'source-unreadable' });
  });

  it.each([
    ['~/exports/f.jsonl', '/home/tester/exports/f.jsonl'],
    ['exports/f.jsonl', '/repo/exports/f.jsonl'],
    ['/abs/f.jsonl', '/abs/f.jsonl'],
  ])('resolves %s to %s', async (path, expected) => {
    const deps = fileDeps(line({ id: 'a', text: 'Hello' }));
    const read = await readSourceEntries(fileSource(path), '/repo', deps);
    expect(deps.stat).toHaveBeenCalledWith(expected);
    expect(deps.readFile).toHaveBeenCalledWith(expected, MAX_SOURCE_FILE_BYTES);
    expect(read).toMatchObject({ status: 'ok', entries: [{ externalId: 'a' }], invalidLines: [], truncated: false });
  });

  it('never reads an invalid or manual source', async () => {
    const deps = fileDeps('');
    expect(await readSourceEntries({ ...fileSource('/x'), valid: false, error: 'bad' }, '/repo', deps)).toEqual({ status: 'unavailable', reason: 'source-unreadable' });
    expect(await readSourceEntries({ id: 'manual', kind: 'manual', label: 'Manual', valid: true, error: null, consent: 'customer-agreed' }, '/repo', deps)).toEqual({ status: 'unavailable', reason: 'source-unreadable' });
    expect(deps.stat).not.toHaveBeenCalled();
  });
});

describe('readSourceEntries for a tracker source', () => {
  it('lists open issues with the label and maps ref, url and createdAt', async () => {
    const listIssues = vi.fn(() => Effect.succeed([issue(1), issue(2)]));
    const createTracker = vi.fn(() => fakeTracker(listIssues));
    const read = await readSourceEntries(githubSource, '/repo', { createTracker });
    expect(createTracker).toHaveBeenCalledWith({ type: 'github', owner: 'acme', repo: 'app-feedback' });
    expect(listIssues).toHaveBeenCalledTimes(1);
    expect(listIssues).toHaveBeenCalledWith({ labels: ['feedback'], limit: 200 });
    expect(read).toEqual({
      status: 'ok',
      invalidLines: [],
      truncated: false,
      entries: [
        { externalId: '#1', text: 'Title 1\n\nBody 1', url: 'https://github.com/acme/app-feedback/issues/1', receivedAt: '2026-12-01T00:00:00.000Z', consent: null },
        { externalId: '#2', text: 'Title 2\n\nBody 2', url: 'https://github.com/acme/app-feedback/issues/2', receivedAt: '2026-12-02T00:00:00.000Z', consent: null },
      ],
    });
  });

  it('creates a linear tracker for a team', async () => {
    const createTracker = vi.fn(() => fakeTracker(() => Effect.succeed([])));
    const linear: ResolvedFeedbackSource = { ...githubSource, tracker: 'linear', owner: undefined, repo: undefined, team: 'CUST' };
    expect(await readSourceEntries(linear, '/repo', { createTracker })).toMatchObject({ status: 'ok', entries: [] });
    expect(createTracker).toHaveBeenCalledWith({ type: 'linear', team: 'CUST' });
  });

  it('answers tracker-auth when the factory throws TrackerAuthError', async () => {
    const createTracker = vi.fn(() => { throw new TrackerAuthError({ tracker: 'github', message: 'secret-ish message' }); });
    const read = await readSourceEntries(githubSource, '/repo', { createTracker });
    expect(read).toEqual({ status: 'unavailable', reason: 'tracker-auth' });
    expect(JSON.stringify(read)).not.toContain('secret-ish message');
  });

  it('answers tracker-unavailable when listIssues fails and leaks no message', async () => {
    const failing = fakeTracker(() => Effect.fail(new GitHubApiError({ operation: 'listIssues', status: 500, message: 'secret-ish message' })));
    const read = await readSourceEntries(githubSource, '/repo', { createTracker: () => failing });
    expect(read).toEqual({ status: 'unavailable', reason: 'tracker-unavailable' });
    expect(JSON.stringify(read)).not.toContain('secret-ish message');
    const throwing = fakeTracker(() => { throw new Error('secret-ish message'); });
    const thrown = await readSourceEntries(githubSource, '/repo', { createTracker: () => throwing });
    expect(thrown).toEqual({ status: 'unavailable', reason: 'tracker-unavailable' });
  });
});
