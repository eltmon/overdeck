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
let home: string;
let restore: () => void;
let world: FakeWorld;
let drivers: KeptStartDriver[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-30T12:00:00.000Z') });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  ({ home, restore } = useTestHome());
  world = newWorld();
  drivers = [];
});

function seed([first, ...others]: string[] = ['first', 'second']): void {
  kept.createKeptConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, harness: 'claude-code', claudeSessionId: 'id-0' }, first!);
  for (const text of others) kept.keepMessageForStart(NAME, text);
}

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

/** Where an attempt stops: `hold` hangs until it is released, which a killed process never is. */
interface Step {
  stopAt: (base: KeptStartDriverDeps, hold: () => Promise<void>) => Partial<KeptStartDriverDeps>;
  texts?: string[];
  delivered?: string[];
  statuses?: string[];
  launches?: number;
}
const STEPS: Record<string, Step> = {
  'the check, before the attempt': { stopAt: (base, hold) => ({
    readiness: { ...base.readiness, signInGap: async () => { await hold(); return null; } },
  }) },
  'the attempt began': { stopAt: (_base, hold) => ({
    startRuntime: vi.fn<StartRuntime>(async () => { await hold(); return { ok: false, error: 'late' }; }),
  }) },
  'before the pane is placed': { launches: 1, stopAt: (base, hold) => ({
    withPaneLock: async (conv, run) => { await hold(); return base.withPaneLock(conv, run); },
  }) },
  'the session started': { stopAt: (base, hold) => ({
    startRuntime: vi.fn<StartRuntime>(async (input, seams = {}) => base.startRuntime(input, {
      ...seams, deliver: async (...args) => { await hold(); return seams.deliver!(...args); },
    })),
  }) },
  'the messages were claimed': { stopAt: (_base, hold) => ({
    prepareText: async (_conv, text) => { await hold(); return text; },
  }) },
  'the text was pasted': { stopAt: (base, hold) => ({
    deliver: vi.fn<Deliver>(async (...args) => { const result = await base.deliver(...args); await hold(); return result; }),
  }) },
  // A command goes alone, so a message is left for the queue. The patrol, which is not part of this test, sends it.
  'the start was finished': {
    texts: ['/review this', 'second'], delivered: ['/review this'], statuses: ['delivered', 'pending'],
    stopAt: (base, hold) => ({ deliver: base.deliver, deliverNext: hold }),
  },
};

describe.each(Object.entries(STEPS))('after: %s', (_name, step) => {
  /** The first process, stopped at its step. */
  async function stopped(): Promise<{ old: KeptStartDriver; release: () => void }> {
    seed(step.texts);
    let release!: () => void;
    const hang = new Promise<void>((resolve) => { release = resolve; });
    const hold = vi.fn(() => hang);
    const old = await boot(step.stopAt(await fakeDeps(world), hold));
    await pass(1_000);
    expect(hold).toHaveBeenCalled();
    return { old, release };
  }
  function expectDeliveredOnce(): void {
    expect(delivered(world)).toEqual(step.delivered ?? ['first\n\nsecond']);
    expect(getConversationByName(NAME)).toMatchObject({ awaitingStart: null, status: 'active' });
    expect(listScheduledMessages(NAME, { includeDelivered: true }).map(({ status }) => status)).toEqual(step.statuses ?? ['delivered', 'delivered']);
    expect(world.live.has(NAME)).toBe(true);
    if (step.launches !== undefined) expect(world.launches).toHaveLength(step.launches);
  }

  it('the next process delivers each message once', async () => {
    const { old } = await stopped();
    old.stop();
    await boot();
    await pass(5 * 60_000);
    expectDeliveredOnce();
  });

  it('the old process, still alive, writes and pastes nothing more', async () => {
    const { release } = await stopped();
    await boot();
    release();
    await pass(5 * 60_000);
    expectDeliveredOnce();
  });

  it('the old process comes back after the new one has finished', async () => {
    const { release } = await stopped();
    await boot();
    await pass(5 * 60_000);
    release();
    await pass(5 * 60_000);
    expectDeliveredOnce();
  });
});

it('a conversation that a crash left waiting, without an attempt, starts at the next boot', async () => {
  seed();
  await boot();
  await pass(0);
  expect(delivered(world)).toEqual(['first\n\nsecond']);
});

it('keeps a session that already works on the message', async () => {
  seed();
  const old = await boot(STEPS['the text was pasted']!.stopAt(await fakeDeps(world), () => NEVER));
  await pass(1_000);
  old.stop();
  await boot();
  await pass(1_000);
  expect(world.launches).toHaveLength(1);
  expect(world.live.get(NAME)).toBe('id-0');
});
