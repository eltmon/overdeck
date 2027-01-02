/** PAN-8467 D-11: the trial's own side of its end. */
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const steps: string[] = [];
const preview = {
  listLiveSessionIds: vi.fn(async () => new Set(['conv-a', 'agent-b'])),
  describeSession: vi.fn(async (id: string) => (id === 'conv-a' ? { kind: 'conversation', label: 'A', conversationName: 'a' } : { kind: 'agent', label: 'B' })),
  stopConversationByName: vi.fn(async (name: string) => { steps.push(`conversation ${name}`); }),
  stopAgentAsOperator: vi.fn(async (id: string) => { steps.push(`agent ${id}`); }),
};
vi.mock('../shutdown/preview.js', () => preview);
vi.mock('../../../../lib/trial/processes.js', () => ({ endTrialProcesses: vi.fn(async () => { steps.push('programs'); return []; }) }));

const { makeTrial } = await import('../../../../lib/trial/__tests__/trial-fixture.js');
const { markDashboardListening, resetDashboardListeningForTests } = await import('../../dashboard-listening.js');
const { askForTrialEnd, startTrialSelf, TRIAL_END, TRIAL_READY } = await import('../trial-self.js');

/** The IPC channel of the process, without the one that Vitest uses itself. */
const channel = new EventEmitter();
const send = vi.fn();
let trial: ReturnType<typeof makeTrial>;
const shutdown = vi.fn(() => { steps.push('shutdown'); });
const real = { on: process.on, send: process.send, connected: process.connected };

beforeEach(() => {
  vi.useFakeTimers();
  steps.length = 0;
  vi.clearAllMocks();
  channel.removeAllListeners();
  resetDashboardListeningForTests();
  trial = makeTrial();
  for (const [name, value] of Object.entries(trial.env)) vi.stubEnv(name, value);
  process.on = ((name: string, listener: () => void) => channel.on(name, listener)) as never;
  process.send = send as never;
  process.connected = true;
});
afterEach(() => {
  Object.assign(process, real);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(trial.root, { recursive: true, force: true });
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('a trial', () => {
  it('says that it is ready when its pages answer', async () => {
    startTrialSelf(shutdown);
    await settle();
    expect(send).not.toHaveBeenCalled();
    markDashboardListening();
    await settle();
    expect(send).toHaveBeenCalledWith(TRIAL_READY);
  });

  it('stops its conversations before itself, and leaves the programs to the one that asked', async () => {
    startTrialSelf(shutdown);
    channel.emit('message', TRIAL_END);
    channel.emit('message', TRIAL_END);
    await settle();
    expect(steps).toEqual(['conversation a', 'agent agent-b', 'shutdown']);
  });

  it('ends its programs too when the Overdeck that started it is gone', async () => {
    startTrialSelf(shutdown);
    channel.emit('disconnect');
    await settle();
    expect(steps).toEqual(['conversation a', 'agent agent-b', 'programs', 'shutdown']);
  });

  it('ends when that Overdeck was gone before it listened', async () => {
    process.connected = false;
    startTrialSelf(shutdown);
    await settle();
    expect(steps.slice(-2)).toEqual(['programs', 'shutdown']);
  });

  it('does not wait for a conversation that never stops', async () => {
    preview.stopConversationByName.mockImplementationOnce(() => new Promise(() => undefined));
    startTrialSelf(shutdown);
    channel.emit('message', TRIAL_END);
    await settle();
    expect(shutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('asks the Overdeck that started it for the end', () => {
    expect(askForTrialEnd()).toBe(true);
    expect(send).toHaveBeenCalledWith(TRIAL_END);
    process.connected = false;
    expect(askForTrialEnd()).toBe(false);
  });
});

it('any other Overdeck listens to nothing', () => {
  vi.stubEnv('OVERDECK_TRIAL', '');
  startTrialSelf(shutdown);
  expect(channel.eventNames()).toEqual([]);
});
