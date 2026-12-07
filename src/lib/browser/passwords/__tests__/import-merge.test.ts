import { describe, expect, it } from 'vitest';

import { mergeBrowserPasswordImportRows } from '../import-merge.js';
import { createOsSeal } from '../os-seal.js';
import { emptyBrowserPasswordVault, unsealBrowserNote, unsealBrowserPassword } from '../vault-file.js';

// PAN-6046 (PRD WI-4): Orca's import merge rules over os-seal with an in-memory key.

const pw = (name: string) => [name, 'pw'].join('-');

async function readySeal() {
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: '/unused',
    homeTag: 't',
    machine: 'm',
    keyProvider: () => Buffer.alloc(32, 3),
  });
  await seal.availability();
  return seal;
}

describe('mergeBrowserPasswordImportRows', () => {
  it('adds new rows once, counts a repeated row in the batch as a duplicate and keeps notes', async () => {
    const seal = await readySeal();
    const merged = mergeBrowserPasswordImportRows(
      seal,
      emptyBrowserPasswordVault(),
      [
        { origin: 'https://a.test/x', username: 'u', password: pw('a'), note: 'n1' },
        { origin: 'https://a.test', username: 'u', password: pw('a') },
        { origin: 'https://a.test', username: 'u', password: pw('b') },
        { origin: 'https://b.test', username: 'u', password: '' },
      ],
      1000,
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.value.summary).toEqual({ imported: 1, duplicates: 1, conflicts: 1, invalid: 1, undecryptable: 0 });
    const [entry] = merged.value.state.index.entries;
    expect(entry).toMatchObject({ origin: 'https://a.test', username: 'u', createdAt: 1000, lastUsedAt: null });
    expect(unsealBrowserPassword(seal, merged.value.state, entry!.id)).toEqual({ ok: true, value: pw('a') });
    expect(unsealBrowserNote(seal, merged.value.state, entry!.id)).toEqual({ ok: true, value: 'n1' });
  });

  it('keeps a past creation time and clamps a future one to now', async () => {
    const seal = await readySeal();
    const merged = mergeBrowserPasswordImportRows(
      seal,
      emptyBrowserPasswordVault(),
      [
        { origin: 'https://a.test', username: 'past', password: pw('a'), createdAt: 500 },
        { origin: 'https://a.test', username: 'future', password: pw('a'), createdAt: 9999 },
      ],
      1000,
    );
    expect(merged.ok && merged.value.state.index.entries.map((entry) => entry.createdAt)).toEqual([500, 1000]);
  });
});
