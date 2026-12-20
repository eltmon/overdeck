/**
 * PAN-6884: what Resume all asks the real conversation resume door for. The
 * door itself is mocked; the service's default `resume` dep is under test.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { handleConversationResume } = vi.hoisted(() => ({
  handleConversationResume: vi.fn(async (_name: string, _body: Record<string, unknown>, _deps: { resumeCause?: string }) => ({ status: 200, body: null })),
}));
vi.mock('../../../../lib/overdeck/conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-runtime.js')>()),
  handleConversationResume,
}));

import {
  _resetBackendRestartRecoveryForTests,
  getBackendRestartRecoverySnapshot,
  seedShutdownOffer,
  startBackendRestartRecovery,
  startBackendRestartResumeAll,
} from '../backend-restart-recovery.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  _resetBackendRestartRecoveryForTests();
});

afterEach(() => {
  _resetBackendRestartRecoveryForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('sends the resume message to interrupted work and leaves it out for idle conversations', async () => {
  startBackendRestartRecovery({
    listConversations: () => [],
    getConversation: (name) => ({ name, tmuxSession: `conv-${name}`, title: name, status: 'ended', endedAt: '2026-12-19T20:13:00.000Z', archivedAt: null }),
    liveSessions: async () => new Set<string>(),
    liveAgentIds: async () => new Set<string>(),
    isPaused: () => false,
    isHeld: () => false,
    settledNames: () => new Set<string>(),
    pressureBand: async () => 'ok',
    pressureNow: async () => null,
    describeConversation: async () => ({}),
    loadOffer: async () => null,
    saveOffer: async () => undefined,
    isShutdownRecordPresent: () => true,
    startRunMarker: async () => ({ unclean: false, reason: 'no-marker' }),
  });
  seedShutdownOffer([
    { kind: 'conversation', id: 'conv-busy', name: 'busy', label: 'busy', wasWorking: true },
    { kind: 'conversation', id: 'conv-idle', name: 'idle', label: 'idle', wasWorking: false },
  ]);

  await startBackendRestartResumeAll({ conversations: ['busy'], idle: ['idle'] });
  await vi.advanceTimersByTimeAsync(0);
  expect((await getBackendRestartRecoverySnapshot()).run?.state).toBe('done');

  expect(handleConversationResume.mock.calls.map(([name, body, deps]) => [name, body, deps.resumeCause])).toEqual([
    ['busy', {}, 'operator'],
    ['idle', { sendResumeContract: false }, 'operator'],
  ]);
});
