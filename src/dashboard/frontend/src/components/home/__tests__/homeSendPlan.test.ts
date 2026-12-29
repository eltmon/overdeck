/**
 * PAN-6034 WI-14: the "Message kind × route × send mode" table, one case per cell.
 */
import { describe, expect, it } from 'vitest';

import { seedDiscussPrompt } from '../homeComposerIntents';
import {
  COMMAND_NOT_SCHEDULABLE_ERROR,
  COMMAND_WITH_ATTACHMENTS_ERROR,
  planHomeSend,
  type HomeSendInput,
} from '../homeSendPlan';

const DRAFT = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';
const FILE = '/home/u/.overdeck/conversation-attachments/draft-x/a1.png';
const plan = (overrides: Partial<HomeSendInput>) => planHomeSend({
  route: 'conversation', text: 'hello', sendMode: 'normally', uploaded: [], uploading: 0, failed: 0,
  harness: 'claude-code', picked: [], draftId: DRAFT, ...overrides,
});

describe('planHomeSend: uploads (FR-17, PAN-7160)', () => {
  it.each(['conversation', 'talk', 'codex'] as const)('hands %s to the upload wait while an upload is in flight or failed', (route) => {
    expect(plan({ route, uploading: 1 })).toEqual({ kind: 'uploads' });
    expect(plan({ route, failed: 1, uploaded: [FILE] })).toEqual({ kind: 'uploads' });
  });

  it('waits for an attachment without text, except on talk', () => {
    expect(plan({ text: ' ', uploading: 1 })).toEqual({ kind: 'uploads' });
    expect(plan({ route: 'talk', text: ' ', uploading: 1 })).toEqual({ kind: 'noop' });
  });

  it('ignores uploads on the terminal route', () => {
    expect(plan({ route: 'terminal', uploading: 1, failed: 1 })).toEqual({ kind: 'terminal', text: 'hello' });
  });

  it('refuses a /pan command with an unfinished or failed attachment', () => {
    expect(plan({ text: '/pan status', uploading: 1 })).toEqual({ kind: 'refuse', error: COMMAND_WITH_ATTACHMENTS_ERROR });
    expect(plan({ text: '/pan status', failed: 1 })).toEqual({ kind: 'refuse', error: COMMAND_WITH_ATTACHMENTS_ERROR });
    expect(plan({ route: 'talk', text: '/pan status', uploading: 1 })).toEqual({ kind: 'uploads' });
  });
});

describe('planHomeSend: plain text and picked skills', () => {
  it('conversation: creates with the text in the selected harness form', () => {
    expect(plan({ text: '/bug-fix x', picked: ['bug-fix'] })).toEqual({
      kind: 'create', then: 'navigate', body: { message: '/bug-fix x', harness: 'claude-code' },
    });
  });

  it('talk: creates with the discuss prompt', () => {
    expect(plan({ route: 'talk', text: 'an idea' })).toEqual({
      kind: 'create', then: 'navigate', body: { message: seedDiscussPrompt('an idea'), harness: 'claude-code' },
    });
  });

  it('a skill picked for Claude Code becomes the sentence for OpenCode (PAN-7868)', () => {
    expect(plan({ harness: 'opencode', text: '/bug-fix x', picked: ['bug-fix'] })).toMatchObject({
      kind: 'create', body: { message: 'Use the bug-fix skill. x', harness: 'opencode' },
    });
  });

  it('codex: creates a Codex conversation with picked skills as $name', () => {
    expect(plan({ route: 'codex', text: '/bug-fix x', picked: ['bug-fix'] })).toEqual({
      kind: 'create', then: 'navigate', body: { message: '$bug-fix x', harness: 'codex' },
    });
  });

  it('terminal: hands the raw text to a terminal and leaves attachments out', () => {
    expect(plan({ route: 'terminal', text: '  ls -la ', uploaded: [FILE] })).toEqual({ kind: 'terminal', text: 'ls -la' });
  });

  it('carries draftId and attachments only with uploaded files', () => {
    expect(plan({ text: 'look', uploaded: [FILE] })).toEqual({
      kind: 'create', then: 'navigate', body: { message: 'look', harness: 'claude-code', draftId: DRAFT, attachments: [FILE] },
    });
  });
});

describe('planHomeSend: attachments only (FR-18)', () => {
  it('conversation and codex create with attachments and no text', () => {
    expect(plan({ text: '', uploaded: [FILE] })).toEqual({
      kind: 'create', then: 'navigate', body: { message: '', harness: 'claude-code', draftId: DRAFT, attachments: [FILE] },
    });
    expect(plan({ route: 'codex', text: ' ', uploaded: [FILE] })).toMatchObject({ kind: 'create', body: { harness: 'codex', attachments: [FILE] } });
  });

  it('talk and terminal do nothing', () => {
    expect(plan({ route: 'talk', text: '', uploaded: [FILE] })).toEqual({ kind: 'noop' });
    expect(plan({ route: 'terminal', text: '', uploaded: [FILE] })).toEqual({ kind: 'noop' });
  });

  it('every route does nothing with no text and no attachments', () => {
    for (const route of ['conversation', 'talk', 'codex', 'terminal'] as const) expect(plan({ route, text: '  ' })).toEqual({ kind: 'noop' });
  });
});

describe('planHomeSend: /pan commands (FR-2, FR-17, FR-20)', () => {
  it('conversation: creates without a message and hands off the command', () => {
    expect(plan({ text: '/pan status' })).toEqual({
      kind: 'create', then: 'handoff-command', command: '/pan status', body: { harness: 'claude-code' },
    });
  });

  it('codex: the same, as a Codex conversation', () => {
    expect(plan({ route: 'codex', text: '/pan status' })).toEqual({
      kind: 'create', then: 'handoff-command', command: '/pan status', body: { harness: 'codex' },
    });
  });

  it('talk: discusses the command text, attachments included', () => {
    expect(plan({ route: 'talk', text: '/pan status', uploaded: [FILE] })).toEqual({
      kind: 'create', then: 'navigate',
      body: { message: seedDiscussPrompt('/pan status'), harness: 'claude-code', draftId: DRAFT, attachments: [FILE] },
    });
  });

  it('terminal: hands the command to a terminal', () => {
    expect(plan({ route: 'terminal', text: '/pan status' })).toEqual({ kind: 'terminal', text: '/pan status' });
  });

  it('refuses a command with attachments on conversation and codex', () => {
    expect(plan({ text: '/pan status', uploaded: [FILE] })).toEqual({ kind: 'refuse', error: COMMAND_WITH_ATTACHMENTS_ERROR });
    expect(plan({ route: 'codex', text: '/pan status', uploaded: [FILE] })).toEqual({ kind: 'refuse', error: COMMAND_WITH_ATTACHMENTS_ERROR });
  });

  it('refuses a scheduled command on the conversation route; codex ignores the mode', () => {
    expect(plan({ text: '/pan status', sendMode: 'when_limit_resets' })).toEqual({ kind: 'refuse', error: COMMAND_NOT_SCHEDULABLE_ERROR });
    expect(plan({ route: 'codex', text: '/pan status', sendMode: 'when_limit_resets' })).toMatchObject({ kind: 'create', then: 'handoff-command' });
  });
});

describe('planHomeSend: conversation-only commands (FR-16)', () => {
  it.each(['conversation', 'talk', 'codex'] as const)('refuses /pan fork on %s', (route) => {
    expect(plan({ route, text: '/pan fork --plain' })).toEqual({
      kind: 'refuse', error: '/pan fork works only inside a conversation that is already open.',
    });
  });

  it('names /handoff in the error and lets the terminal take it', () => {
    expect(plan({ text: '/handoff ship it' })).toEqual({ kind: 'refuse', error: '/handoff works only inside a conversation that is already open.' });
    expect(plan({ route: 'terminal', text: '/handoff ship it' })).toEqual({ kind: 'terminal', text: '/handoff ship it' });
  });
});

describe('planHomeSend: when the limit resets (FR-13, FR-14)', () => {
  it('conversation: creates without a first message and schedules the text', () => {
    expect(plan({ text: 'later', sendMode: 'when_limit_resets', uploaded: [FILE] })).toEqual({
      kind: 'create', then: 'schedule', scheduleText: 'later',
      body: { harness: 'claude-code', draftId: DRAFT, attachments: [FILE], deliverFirstMessage: false },
    });
  });

  it('talk: schedules the discuss prompt', () => {
    expect(plan({ route: 'talk', text: 'idea', sendMode: 'when_limit_resets' })).toEqual({
      kind: 'create', then: 'schedule', scheduleText: seedDiscussPrompt('idea'), body: { harness: 'claude-code', deliverFirstMessage: false },
    });
  });

  it('codex and terminal send now', () => {
    expect(plan({ route: 'codex', text: 'now', sendMode: 'when_limit_resets' })).toMatchObject({ kind: 'create', then: 'navigate' });
    expect(plan({ route: 'terminal', text: 'ls', sendMode: 'when_limit_resets' })).toEqual({ kind: 'terminal', text: 'ls' });
  });

  it('sends now for a harness that cannot schedule', () => {
    expect(plan({ harness: 'pi', text: 'now', sendMode: 'when_limit_resets' })).toMatchObject({ kind: 'create', then: 'navigate' });
  });
});
