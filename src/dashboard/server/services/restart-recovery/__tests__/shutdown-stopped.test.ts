/** PAN-6884: a settle is written on the thread's root, so a stopped child counts as settled with it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settleConversation } from '../../../../../lib/overdeck/conversation-triage-store.js';
import { archiveConversation, createConversation } from '../../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../../lib/overdeck/infra.js';
import { settledConversationNames } from '../shutdown-stopped.js';

let home: string;
const savedHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6884-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const create = (name: string, parentName?: string) =>
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', parentName });

describe('settledConversationNames', () => {
  it('names settled conversations and the children of a settled root, not open or unknown ones', () => {
    create('done');
    create('child', 'done');
    create('open');
    settleConversation('done');
    expect([...settledConversationNames(['done', 'child', 'open', 'missing'])].sort()).toEqual(['child', 'done']);
  });

  it('reads a grandchild through its root, and a child of an archived root on its own', () => {
    create('root');
    create('mid', 'root');
    create('leaf', 'mid');
    settleConversation('root');
    expect([...settledConversationNames(['leaf'])]).toEqual(['leaf']);
    archiveConversation('root');
    expect([...settledConversationNames(['leaf'])]).toEqual([]);
  });

  it('leaves out what only the idle sweep settled, when asked to (PAN-7512)', () => {
    create('swept');
    create('swept-child', 'swept');
    create('by-hand');
    create('merged');
    settleConversation('swept', 'idle');
    settleConversation('by-hand', 'manual');
    settleConversation('merged', 'merge');
    const names = ['swept', 'swept-child', 'by-hand', 'merged'];
    expect([...settledConversationNames(names)].sort()).toEqual(['by-hand', 'merged', 'swept', 'swept-child']);
    expect([...settledConversationNames(names, { exceptIdle: true })].sort()).toEqual(['by-hand', 'merged']);
  });
});
