/** A test database, and a world of fake sessions and transcripts that outlives every driver (PAN-8169). */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vi } from 'vitest';

import type { ChatMessage } from '@overdeck/contracts';

import type { KeptStartDriverDeps } from '../kept-start-driver.js';
import type { StartReadinessDeps } from '../start-readiness.js';

export interface FakeWorld {
  /** The transcript of each session id, in order. */
  transcripts: Map<string, string[]>;
  /** The live session of a conversation. */
  live: Map<string, string>;
  launches: string[];
  ready: { agent: boolean; signedIn: boolean; installFails: boolean };
  launchError: string | null;
  /** The last holder of each conversation's pane lock. */
  paneLocks: Map<string, Promise<unknown>>;
}

export function newWorld(): FakeWorld {
  return { transcripts: new Map(), live: new Map(), launches: [], ready: { agent: true, signedIn: true, installFails: false }, launchError: null, paneLocks: new Map() };
}

export const delivered = (world: FakeWorld): string[] => [...world.transcripts.values()].flat();

export function userRow(text: string, index = 0): ChatMessage {
  return { id: `u${index}`, role: 'user', text, createdAt: '2026-12-30T12:00:00.000Z' };
}

/** A temporary home with its own database. Call `closeOverdeckDatabase` around it. */
export function useTestHome(): { home: string; restore: () => void } {
  const before = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
  const home = join(tmpdir(), `kept-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = home;
  return {
    home,
    restore: () => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function fakeReadiness(world: FakeWorld): StartReadinessDeps {
  type Job = ReturnType<StartReadinessDeps['installer']['start']>['job'];
  let job: Job = { state: 'idle' };
  const startedAt = new Date(0).toISOString();
  return {
    installer: {
      report: () => {
        // The install has ended when the program is there.
        if (job.state === 'running' && world.ready.agent) job = { state: 'succeeded', trigger: job.trigger, startedAt: job.startedAt, finishedAt: job.startedAt };
        return { starting: false, targets: { claude: { block: null, job }, codex: { block: null, job }, agy: { block: null, job } } as never };
      },
      start: vi.fn((_target, trigger) => {
        job = world.ready.installFails
          ? { state: 'failed', trigger, startedAt, finishedAt: startedAt, message: 'no space left' }
          : { state: 'running', trigger, startedAt, detail: null, missing: null };
        return { block: null, job };
      }),
    },
    automaticInstallAllowed: () => true,
    isLowData: () => false,
    now: Date.now,
    agentInstalled: async () => world.ready.agent,
    configuredPath: () => undefined,
    toolsInstalled: async () => true,
    backendAvailable: async () => true,
    providerGap: async () => null,
    signInGap: vi.fn(async () => (world.ready.signedIn ? null : { kind: 'sign-in' as const })),
  };
}

let sessions = 0;

/** The dependencies of one process. Two drivers with the same world are two processes on one machine. */
export async function fakeDeps(world: FakeWorld, overrides: Partial<KeptStartDriverDeps> = {}): Promise<KeptStartDriverDeps> {
  const { evidenceInMessages } = await import('../kept-start-evidence.js');
  const deps: KeptStartDriverDeps = {
    readiness: fakeReadiness(world),
    startAccount: vi.fn(async () => ({ kind: 'ask' as const })),
    // The shape of the real one: launch, deliver when there is a message, never throw.
    startRuntime: vi.fn(async (input, seams = {}) => {
      try {
        if (world.launchError) throw new Error(world.launchError);
        await (seams.placePane ?? (<T>(place: () => Promise<T>) => place()))(async () => {
          world.launches.push(input.claudeSessionId);
          world.live.set(input.conv.name, input.claudeSessionId);
        });
        await Promise.resolve();
        if (input.message) await seams.deliver!(input.tmuxSession, input.message, 'conversation-message', 'auto', { origin: 'typed' });
        return { ok: true as const };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        seams.recordFailure?.(input.conv.name, reason);
        return { ok: false as const, error: reason };
      }
    }),
    deliver: vi.fn(async (session: string, text: string) => {
      const id = world.live.get(session.slice('conv-'.length));
      if (!id) return { ok: false, path: 'tmux' as const, failure: 'no session' };
      world.transcripts.set(id, [...(world.transcripts.get(id) ?? []), text]);
      return { ok: true, path: 'tmux' as const };
    }),
    stopRuntime: vi.fn(async (conv) => { world.live.delete(conv.name); }),
    sessionAlive: async (conv) => world.live.has(conv.name),
    launchedBefore: (conv) => world.launches.includes(conv.claudeSessionId ?? ''),
    readEvidence: async (conv, sent) => evidenceInMessages((world.transcripts.get(conv.claudeSessionId ?? '') ?? []).map(userRow), sent),
    prepareText: async (_conv, text) => text,
    deliverNext: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    withPaneLock: async (conv, run) => {
      const turn = (world.paneLocks.get(conv.name) ?? Promise.resolve()).then(run);
      world.paneLocks.set(conv.name, turn.catch(() => undefined));
      return turn;
    },
    newSessionId: () => `session-${++sessions}`,
    isDraining: () => false,
    notify: vi.fn(),
    started: vi.fn(),
    now: Date.now,
  };
  return { ...deps, ...overrides };
}
