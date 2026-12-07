import { describe, expect, it } from 'vitest';

import { decideBrowserPasswordSave } from '../save-decision.js';

// PAN-6046 (PRD WI-9): Orca's save-or-update table. Values are built at runtime.

const pw = (n: number) => ['pw', String(n)].join('-');
const saved = [
  { id: 'e1', username: 'ada', password: pw(1) },
  { id: 'e2', username: 'bob', password: pw(2) },
];

describe('decideBrowserPasswordSave', () => {
  it('saves a new username', () => {
    expect(decideBrowserPasswordSave({ username: 'cy', password: pw(3), formKind: 'login', saved })).toEqual({
      kind: 'save',
      username: 'cy',
      password: pw(3),
    });
  });

  it('updates a known username with another password', () => {
    expect(decideBrowserPasswordSave({ username: ' ada ', password: pw(9), formKind: 'login', saved })).toEqual({
      kind: 'update',
      entryId: 'e1',
      username: 'ada',
      password: pw(9),
    });
  });

  it('only marks a known pair as used', () => {
    expect(decideBrowserPasswordSave({ username: 'ada', password: pw(1), formKind: 'login', saved })).toEqual({
      kind: 'none',
      usedEntryId: 'e1',
    });
  });

  it('matches by password when the form has no username', () => {
    expect(decideBrowserPasswordSave({ username: null, password: pw(2), formKind: 'login', saved })).toEqual({
      kind: 'none',
      usedEntryId: 'e2',
    });
    expect(decideBrowserPasswordSave({ username: null, password: pw(5), formKind: 'login', saved })).toEqual({
      kind: 'save',
      username: '',
      password: pw(5),
    });
  });

  it('updates the only saved login from a change-password form', () => {
    expect(
      decideBrowserPasswordSave({ username: null, password: pw(7), formKind: 'change', saved: [saved[0]!] }),
    ).toEqual({ kind: 'update', entryId: 'e1', username: 'ada', password: pw(7) });
  });
});
