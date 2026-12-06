/**
 * PAN-5803 WI-4: the persisted restart-recovery offer. Files live in a fresh
 * temp directory; writes are counted through the injected writer.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetOfferStoreForTests, loadOffer, saveOffer, type PersistedOffer } from '../offer-store.js';

let dir: string;
let path: string;
let writes: string[];

function offer(overrides: Partial<PersistedOffer> = {}): PersistedOffer {
  return {
    version: 1,
    cause: 'reboot',
    lostAtMs: Date.parse('2026-12-01T10:00:00.000Z'),
    names: ['alpha', 'beta'],
    agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', label: 'PAN-1 work agent', role: 'work' }],
    settled: false,
    endedAtSeen: { alpha: '2026-12-01T10:01:00.000Z' },
    details: { alpha: { session: 'conv-alpha', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: null, lastActivityAt: null } },
    notListed: [{ id: 'gamma', kind: 'conversation', label: 'Gamma', reason: 'paused' }],
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5803-offer-'));
  path = join(dir, 'restart-recovery-offer.json');
  writes = [];
  _resetOfferStoreForTests({
    path: () => path,
    writeFileAtomic: async (target, content) => {
      writes.push(content);
      await writeFile(`${target}.tmp`, content, 'utf8');
      await rename(`${target}.tmp`, target);
    },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  _resetOfferStoreForTests();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('offer store', () => {
  it('round-trips an offer', async () => {
    const saved = offer();
    await saveOffer(saved);
    expect(await loadOffer()).toEqual(saved);
  });

  it('loads null when there is no file', async () => {
    expect(await loadOffer()).toBeNull();
  });

  it('writes identical consecutive saves once', async () => {
    await saveOffer(offer());
    await saveOffer(offer());
    expect(writes).toHaveLength(1);
    await saveOffer(offer({ names: ['alpha'] }));
    expect(writes).toHaveLength(2);
  });

  it('deletes the file for null', async () => {
    await saveOffer(offer());
    expect(existsSync(path)).toBe(true);
    await saveOffer(null);
    expect(existsSync(path)).toBe(false);
    await expect(saveOffer(null)).resolves.toBeUndefined();
  });

  it('loads an unparseable or invalid file as null and deletes it', async () => {
    writeFileSync(path, '{ not json');
    expect(await loadOffer()).toBeNull();
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, JSON.stringify({ ...offer(), cause: 'meteor' }));
    expect(await loadOffer()).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  it('lands concurrent saves in call order', async () => {
    const last = offer({ names: ['last'] });
    await Promise.all([saveOffer(offer({ names: ['first'] })), saveOffer(null), saveOffer(last)]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(last);
    expect(writes.map((w) => (JSON.parse(w) as PersistedOffer).names)).toEqual([['first'], ['last']]);
  });
});
