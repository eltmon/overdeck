/** PAN-7886: the stored owner of a linked machine or a connected app. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase } from '../infra.js';
import { forgetPeerOwner, getPeerOwner, listPeerOwners, proveMine, sayPeerOwner } from '../peer-owner-records.js';

const PEER = 'machine:env-desk';
const before = process.env.OVERDECK_HOME;
let home: string;

beforeEach(() => {
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7886-owners-'));
  process.env.OVERDECK_HOME = home;
});
afterEach(() => {
  closeOverdeckDatabase();
  if (before === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

describe('peer-owner-records', () => {
  it('knows nothing of a peer without a row', () => {
    expect(getPeerOwner(PEER)).toBeNull();
    expect(listPeerOwners()).toEqual([]);
  });

  it('the word of the owner outranks a proof, whichever comes first', () => {
    sayPeerOwner(PEER, 'other', 1);
    proveMine(PEER, 2);
    expect(getPeerOwner(PEER)).toEqual({ owner: 'other', proof: 'owner-said' });

    proveMine('machine:env-laptop', 1);
    expect(getPeerOwner('machine:env-laptop')).toEqual({ owner: 'mine', proof: 'account' });
    sayPeerOwner('machine:env-laptop', 'other', 2);
    proveMine('machine:env-laptop', 3);
    expect(getPeerOwner('machine:env-laptop')).toEqual({ owner: 'other', proof: 'owner-said' });
  });

  it('ac5: keeps the fact over a restart', () => {
    sayPeerOwner(PEER, 'other', 1);
    closeOverdeckDatabase();
    expect(listPeerOwners()).toEqual([{ peer: PEER, owner: 'other', proof: 'owner-said' }]);
  });

  it('forgets one peer only', () => {
    sayPeerOwner(PEER, 'other', 1);
    sayPeerOwner('token:t', 'mine', 1);
    forgetPeerOwner(PEER);
    expect(listPeerOwners()).toEqual([{ peer: 'token:t', owner: 'mine', proof: 'owner-said' }]);
  });
});
