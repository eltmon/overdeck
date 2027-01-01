/** PAN-8195: what the setup of a bot needs from its service, whichever it is, and the loop that all of them receive with. */
import { randomUUID } from 'node:crypto';

import type { ManagedBotMessengerHealth, ManagedBotMessengerIdentity, ManagedBotMessengerProvider } from '@overdeck/contracts';

import {
  getManagedBotMessenger,
  leaseManagedBotMessenger,
  listManagedBotMessengers,
  type ManagedBotMessengerRecord,
  type ManagedBotMessengerRef,
  releaseManagedBotMessenger,
  setManagedBotMessengerHealth,
  sweepManagedBotMessengers,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { messengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { type MessengerDoor, MessengerError } from './messengers-door.js';

export interface MessengerWebhook {
  readonly host: string;
  readonly pending: number;
}

export interface MessengerAdapter {
  readonly provider: ManagedBotMessengerProvider;
  /** Whose token it is, and what stands in the way. Changes nothing there. */
  inspect(token: string): Promise<{ readonly identity: ManagedBotMessengerIdentity; readonly webhook: MessengerWebhook | null }>;
  /** Only after the operator confirmed it. */
  removeWebhook(token: string): Promise<void>;
  /** What to open with a code; null when the person has to send it by hand. */
  linkOf(messenger: ManagedBotMessengerIdentity, code: string): string | null;
  /** A fixed sentence to the direct chat of one person, once for each id. */
  tellPerson(ref: ManagedBotMessengerRef, person: string, id: string, text: string): Promise<void>;
  /** Begins to receive again, now with the token that is stored. Nothing on a server that does not receive. */
  wake(ref: ManagedBotMessengerRef): void;
  /** Ends the receiver at once. */
  end(ref: ManagedBotMessengerRef): void;
}

export interface ManagedBotMessengers extends MessengerAdapter {
  start(): void;
  /** Resolves when nothing is received any more. */
  stop(): Promise<void>;
  readonly door: MessengerDoor;
}

/** How a person sends the code that the operator gave them. */
export const MESSENGER_LINK_CODE = /^\s*(?:link\s+)?([A-Za-z0-9_-]{32})\s*$/;

export const MESSENGER_TEXT = {
  linkedOwner: 'This account is yours in Overdeck now. Write here to ask the bots that you connect to it.',
  linkedPerson: 'You are on the list. The person who runs this Overdeck still has to say which bot you can ask.',
  listFull: 'Nobody else can be added to this bot now.',
  help: 'Write here what you want a bot to do, with its name first. Write "stop" to end what it does.',
  forwarded: 'Nothing started: a forwarded message is not a request. Reply to it, and write what you want to know.',
} as const;

/** How long a receiver counts without a sign of it. Longer than one request and the work after it. */
const LEASE_MS = 3 * 60_000;
const SCAN_MS = 30_000;
const SWEEP_MS = 6 * 3_600_000;
const PAUSE_MS = { first: 2_000, most: 60_000, standing: 5 * 60_000 } as const;

const HEALTH_OF: Partial<Record<MessengerError['code'] | 'failed', ManagedBotMessengerHealth>> = {
  unauthorized: 'token-refused', 'other-receiver': 'other-receiver', 'webhook-set': 'webhook-set', 'account-changed': 'account-changed', 'missing-permission': 'permission-missing', 'unsupported-host': 'host-missing',
};

/** Resolves at once when the signal is over. */
export function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface MessengerReceiving {
  readonly messenger: ManagedBotMessengerRecord;
  readonly token: string;
  /** This process, as the lease names it. */
  readonly receiver: string;
  readonly signal: AbortSignal;
  /** Call it before each event: false means that another process receives now, so this one must stop. */
  renew(): boolean;
  /** The service answered. */
  arrived(): void;
}

/**
 * Keeps one receiver for each connected bot of a service. `receive` runs until its connection is over, and rejects with a
 * `MessengerError` when the service was not reached or refused; it is called again after a pause.
 *
 * When another program receives, or a webhook does, this one only waits and looks again. It never takes the messages away from it.
 * The same with `selfId` for a bot that the operator connected on another computer: it stays there until they connect it here.
 */
export function messengerReceivers(provider: ManagedBotMessengerProvider, receive: (at: MessengerReceiving) => Promise<void>, deps: { readonly now: () => number; readonly log: (line: string) => void; readonly selfId?: () => Promise<string> }) {
  const receiver = randomUUID();
  const running = new Map<string, { readonly abort: AbortController; readonly done: Promise<void> }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let sweptAtMs = 0;

  async function keep(ref: ManagedBotMessengerRef, signal: AbortSignal): Promise<void> {
    let pauseMs: number = PAUSE_MS.first;
    while (!signal.aborted) {
      const messenger = getManagedBotMessenger(ref);
      if (messenger?.state !== 'active') return;
      if (deps.selfId !== undefined && messenger.hostId !== await deps.selfId()) {
        setManagedBotMessengerHealth(ref, 'host-missing');
        await pauseFor(PAUSE_MS.standing, signal);
        continue;
      }
      const renew = (): boolean => !signal.aborted && leaseManagedBotMessenger(ref, receiver, deps.now() + LEASE_MS, deps.now());
      if (!renew()) {
        await pauseFor(SCAN_MS, signal);
        continue;
      }
      let code: MessengerError['code'] | 'failed' = 'failed';
      let waitMs: number | null = null;
      try {
        const token = await messengerToken(ref);
        if (token === null) throw new MessengerError('unauthorized', 'there is no token');
        await receive({
          messenger, token, receiver, signal, renew,
          arrived() {
            pauseMs = PAUSE_MS.first;
            setManagedBotMessengerHealth(ref, 'receiving');
          },
        });
        continue;
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof MessengerError) [code, waitMs] = [error.code, error.retryAfterMs];
      }
      const standing = HEALTH_OF[code];
      setManagedBotMessengerHealth(ref, standing ?? 'offline');
      deps.log(`[${provider}-bot] ${ref.installationId} not_receiving ${code}`);
      await pauseFor(waitMs ?? (standing === undefined ? pauseMs : PAUSE_MS.standing), signal);
      pauseMs = Math.min(pauseMs * 2, PAUSE_MS.most);
    }
  }

  function begin(ref: ManagedBotMessengerRef): void {
    const abort = new AbortController();
    const before = running.get(ref.installationId);
    before?.abort.abort();
    const done = (before?.done ?? Promise.resolve()).then(() => keep(ref, abort.signal)).catch(() => deps.log(`[${provider}-bot] ${ref.installationId} receiver_failed`)).finally(() => {
      if (running.get(ref.installationId)?.abort !== abort) return;
      running.delete(ref.installationId);
      releaseManagedBotMessenger(ref, receiver);
    });
    running.set(ref.installationId, { abort, done });
  }

  function scan(): void {
    if (deps.now() - sweptAtMs > SWEEP_MS) {
      sweptAtMs = deps.now();
      sweepManagedBotMessengers(deps.now());
    }
    for (const messenger of listManagedBotMessengers()) if (messenger.provider === provider && !running.has(messenger.installationId)) begin(messenger);
  }

  return {
    start(): void {
      if (timer !== null) return;
      timer = setInterval(scan, SCAN_MS);
      timer.unref?.();
      scan();
    },
    /** Resolves when the last one ended. */
    async stop(): Promise<void> {
      if (timer !== null) clearInterval(timer);
      timer = null;
      const all = [...running.values()];
      for (const { abort } of all) abort.abort();
      await Promise.all(all.map(({ done }) => done));
    },
    wake(ref: ManagedBotMessengerRef): void {
      if (timer !== null) begin(ref);
    },
    end(ref: ManagedBotMessengerRef): void {
      running.get(ref.installationId)?.abort.abort();
    },
  };
}
