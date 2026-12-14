import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FeedbackStoreState, StoredFeedbackItem } from '../factory-signals-model.js';
import {
  appendFeedbackAudit,
  countOpenItems,
  customerFeedbackDir,
  readFeedbackAudit,
  readFeedbackState,
  withFeedbackLock,
  writeFeedbackState,
} from '../factory-signals-store.js';

let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'feedback-store-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

function item(id: string, purged = false): StoredFeedbackItem {
  return {
    id,
    key: `manual\u0000${id}`,
    sourceId: 'manual',
    externalId: id,
    url: null,
    receivedAt: null,
    importedAt: '2026-12-01T00:00:00.000Z',
    importedBy: 'operator',
    consent: { basis: 'customer-agreed', recordedAt: '2026-12-01T00:00:00.000Z', recordedBy: 'operator' },
    excerpt: purged ? null : `excerpt ${id}`,
    purgedAt: purged ? '2026-12-02T00:00:00.000Z' : null,
    purgedBy: purged ? 'operator' : null,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('customerFeedbackDir', () => {
  it('places a project under <OVERDECK_HOME>/customer-feedback', () => {
    expect(customerFeedbackDir('acme')).toBe(join(home, 'customer-feedback', 'acme'));
  });

  it.each(['../x', '.', '..', 'a/b', '', 'x'.repeat(65)])('throws on %j and creates nothing', async (key) => {
    expect(() => customerFeedbackDir(key)).toThrow(/invalid project key/);
    await expect(readFeedbackState(key)).rejects.toThrow(/invalid project key/);
    expect(await readdir(home)).toEqual([]);
  });
});

describe('readFeedbackState and writeFeedbackState', () => {
  it('reads a missing state as empty without creating a file', async () => {
    expect(await readFeedbackState('acme')).toEqual({ kind: 'ok', state: { v: 1, projectKey: 'acme', items: [], proposals: [] } });
    expect(await readdir(home)).toEqual([]);
  });

  it('round-trips a written state with mode 0o600 and leaves no temp file', async () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('a')],
      proposals: [{ id: 'p', status: 'open', createdAt: 't', updatedAt: 't', itemIds: ['a'], conversion: null, dismissal: null }],
    };
    await writeFeedbackState(state);
    expect(await readFeedbackState('acme')).toEqual({ kind: 'ok', state });
    const dir = customerFeedbackDir('acme');
    expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it.each([
    ['not JSON', '{not json'],
    ['another version', JSON.stringify({ v: 2, projectKey: 'acme', items: [], proposals: [] })],
    ['another project', JSON.stringify({ v: 1, projectKey: 'other', items: [], proposals: [] })],
    ['missing arrays', JSON.stringify({ v: 1, projectKey: 'acme' })],
  ])('reads %s as unreadable and leaves the bytes unchanged', async (_name, content) => {
    const dir = customerFeedbackDir('acme');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'state.json'), content);
    expect(await readFeedbackState('acme')).toEqual({ kind: 'unreadable' });
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toBe(content);
  });
});

describe('audit log', () => {
  it('appends lines in order and reads a missing log as empty', async () => {
    expect(await readFeedbackAudit('acme')).toEqual([]);
    await appendFeedbackAudit('acme', { at: '1', actor: 'operator', action: 'manual', outcome: 'ok', itemIds: ['a'] });
    await appendFeedbackAudit('acme', { at: '2', actor: 'operator', action: 'approve', outcome: 'created', proposalId: 'p', attempt: 1, issueId: 'PAN-1' });
    const lines = await readFeedbackAudit('acme');
    expect(lines.map((line) => line.at)).toEqual(['1', '2']);
    expect(lines[1]).toMatchObject({ action: 'approve', outcome: 'created', issueId: 'PAN-1' });
    expect((await stat(join(customerFeedbackDir('acme'), 'audit.jsonl'))).mode & 0o777).toBe(0o600);
  });

  it('skips a torn final line', async () => {
    await appendFeedbackAudit('acme', { at: '1', actor: 'operator', action: 'dismiss', outcome: 'ok' });
    const file = join(customerFeedbackDir('acme'), 'audit.jsonl');
    await writeFile(file, `${await readFile(file, 'utf8')}{"at":"2"`);
    expect((await readFeedbackAudit('acme')).map((line) => line.at)).toEqual(['1']);
  });
});

describe('countOpenItems', () => {
  it('counts non-purged items in open proposals only', () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('a'), item('b', true), item('c'), item('d')],
      proposals: [
        { id: 'p1', status: 'open', createdAt: 't', updatedAt: 't', itemIds: ['a', 'b'], conversion: null, dismissal: null },
        { id: 'p2', status: 'dismissed', createdAt: 't', updatedAt: 't', itemIds: ['c'], conversion: null, dismissal: { at: 't', by: 'operator', reason: null } },
        { id: 'p3', status: 'converted', createdAt: 't', updatedAt: 't', itemIds: ['d'], conversion: null, dismissal: null },
      ],
    };
    expect(countOpenItems(state)).toBe(1);
  });
});

describe('withFeedbackLock', () => {
  it('runs calls on one key in order', async () => {
    const gate = deferred();
    const events: string[] = [];
    const first = withFeedbackLock('acme', async () => {
      events.push('first-start');
      await gate.promise;
      events.push('first-end');
      return 1;
    });
    const second = withFeedbackLock('acme', async () => {
      events.push('second-start');
      return 2;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['first-start']);
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('runs calls on two keys concurrently', async () => {
    const gateA = deferred();
    const gateB = deferred();
    const started: string[] = [];
    const a = withFeedbackLock('acme', async () => { started.push('a'); await gateA.promise; });
    const b = withFeedbackLock('other', async () => { started.push('b'); await gateB.promise; });
    await Promise.resolve();
    await Promise.resolve();
    expect(started.sort()).toEqual(['a', 'b']);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([a, b]);
  });

  it('keeps the chain going after a rejected call', async () => {
    const failed = withFeedbackLock('acme', async () => { throw new Error('boom'); });
    const next = withFeedbackLock('acme', async () => 'ok');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });
});
