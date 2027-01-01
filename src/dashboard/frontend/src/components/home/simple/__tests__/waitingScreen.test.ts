import { describe, expect, it } from 'vitest';
import type { ConversationStartWait } from '@overdeck/contracts';
import { waitingScreen, type WaitingScreen } from '../waitingScreen';

describe('waitingScreen', () => {
  it.each<[WaitingScreen, ConversationStartWait['state'], ConversationStartWait['action']]>([
    ['account', 'needs-you', { kind: 'account' }],
    ['parts', 'working', null],
    ['get-parts', 'needs-you', { kind: 'tool', id: 'codex' }],
    ['sign-in', 'needs-you', { kind: 'sign-in', terminal: 'codex', label: 'Sign in to ChatGPT' }],
    ['failed', 'failed', { kind: 'retry' }],
    ['failed', 'failed', null],
    ['failed', 'needs-you', { kind: 'retry' }],
    ['stuck', 'needs-you', { kind: 'settings', path: 'Settings → Providers → OpenRouter' }],
    ['stuck', 'needs-you', null],
    ['on-its-way', 'starting', null],
  ])('is %s for %s with %j', (screen, state, action) => {
    expect(waitingScreen({ state, line: 'Installing Codex', action })).toBe(screen);
  });
});
