/**
 * PAN-8169 WI-3: whatever step of an attempt a crash hits, the next driver on the same database
 * brings each message into the transcript exactly once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KeptStartDriver, KeptStartDriverDeps } from '../kept-start-driver.js';
import { delivered, fakeDeps, newWorld, useTestHome, type FakeWorld } from './kept-start-harness.js';

const { closeOverdeckDatabase } = await import('../infra.js');
const { getConversationByName } = await import('../conversations.js');
const { listScheduledMessages } = await import('../conversation-scheduled-messages.js');
const kept = await import('../kept-start.js');
const { createKeptStartDriver } = await import('../kept-start-driver.js');

const NAME = 'fresh';
let restore: () => void;
let world: FakeWorld;
let drivers: KeptStartDriver[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-30T12:00:00.000Z') });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  const testHome = useTestHome();
  restore = testHome.restore;
  world = newWorld();
  drivers = [];
  kept.createKeptConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: testHome.home, harness: 'claude-code', claudeSessionId: 'id-0' }, 'first');
  kept.keepMessageForStart(NAME, 'second');
});

afterEach(() => {
  for (const driver of drivers) driver.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  restore();
});

type Deliver = KeptStartDriverDeps['deliver'];
type StartRuntime = KeptStartDriverDeps['startRuntime'];
const NEVER = new Promise<never>(() => {});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function boot(overrides: Partial<KeptStartDriverDeps> = {}): Promise<KeptStartDriver> {
  const driver = createKeptStartDriver(await fakeDeps(world, overrides));
  drivers.push(driver);
  driver.start();
  return driver;
}

/** Each step hangs until `release`, which a killed process never gets. */
const STEPS: Record<string, (base: KeptStartDriverDeps, hang: Promise<void>) => Partial<KeptStartDriverDeps>> = {
  'the check, before the attempt': (base, hang) => ({
    readiness: { ...base.readiness, missingKey: async () => { await hang; return null; } },
  }),
  'the attempt began': (_base, hang) => ({
    startRuntime: vi.fn<StartRuntime>(async () => { await hang; return { ok: false, error: 'late' }; }),
  }),
  'the session started': (base, hang) => ({
    startRuntime: vi.fn<StartRuntime>(async (input, seams = {}) => base.startRuntime(input, {
      ...seams, deliver: async (...args) => { await hang; return seams.deliver!(...args); },
    })),
  }),
  'the messages were claimed': (_base, hang) => ({
    prepareText: async (_conv, text) => { await hang; return text; },
  }),
  'the text was pasted': (base, hang) => ({
    deliver: vi.fn<Deliver>(async (...args) => { const result = await base.deliver(...args); await hang; return result; }),
  }),
  'the start was finished': (base, hang) => ({
    deliver: base.deliver, deliverNext: async () => { await hang; },
  }),
};

describe.each(Object.keys(STEPS))('after: %s', (step) => {
  it('the next process delivers each message once', async () => {
    const base = await fakeDeps(world);
    const old = await boot(STEPS[step]!(base, NEVER));
    await pass(1_000);
    old.stop();
    await boot();
    await pass(5 * 60_000);
    expect(delivered(world)).toEqual(['first\n\nsecond']);
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: null, status: 'active' });
    expect(listScheduledMessages(NAME, { includeDelivered: true }).map(({ status }) => status)).toEqual(['delivered', 'delivered']);
  });

  it('the old process, still alive, writes and pastes nothing more', async () => {
    const base = await fakeDeps(world);
    let release!: () => void;
    await boot(STEPS[step]!(base, new Promise<void>((resolve) => { release = resolve; })));
    await pass(1_000);
    await boot();
    release();
    await pass(5 * 60_000);
    expect(delivered(world)).toEqual(['first\n\nsecond']);
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: null, status: 'active' });
    expect(world.live.has(NAME)).toBe(true);
  });

  it('the old process comes back after the new one has finished', async () => {
    const base = await fakeDeps(world);
    let release!: () => void;
    await boot(STEPS[step]!(base, new Promise<void>((resolve) => { release = resolve; })));
    await pass(1_000);
    await boot();
    await pass(5 * 60_000);
    release();
    await pass(5 * 60_000);
    expect(delivered(world)).toEqual(['first\n\nsecond']);
    expect(world.live.has(NAME)).toBe(true);
  });
});

it('a conversation that a crash left waiting, without an attempt, starts at the next boot', async () => {
  await boot();
  await pass(0);
  expect(delivered(world)).toEqual(['first\n\nsecond']);
});

it('keeps a session that already works on the message', async () => {
  const base = await fakeDeps(world);
  const old = await boot(STEPS['the text was pasted']!(base, NEVER));
  await pass(1_000);
  old.stop();
  await boot();
  await pass(1_000);
  expect(world.launches).toHaveLength(1);
  expect(world.live.get(NAME)).toBe('id-0');
});
