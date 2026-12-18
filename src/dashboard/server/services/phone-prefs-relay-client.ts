/**
 * Applies the phone notification-preferences boxes the overdeck.ai directory relays to this machine
 * (PRD PAN-5022 D-7, D-11). Boxes are handled one at a time in arrival order (the directory sends
 * every held box, oldest first, right after each welcome). A box this machine stored, found stale or
 * rejected for good is answered with `prefs-ack`; a local failure sends nothing, so the directory
 * keeps the box and sends it again on the next hello. Logs name the reason and the clientId only,
 * never the box.
 */
import type { DirectoryToMachineFrame, MachineToDirectoryFrame } from '@overdeck/contracts';

import { applyRelayedPrefs, shouldAck, type RelayDeps } from '../../../lib/push/phone-prefs-relay.js';

export interface PrefsRelayDirectory {
  send(frame: MachineToDirectoryFrame): boolean;
  on<T extends DirectoryToMachineFrame['type']>(type: T, handler: (frame: Extract<DirectoryToMachineFrame, { type: T }>) => void): () => void;
}

type PrefsEvent = Extract<DirectoryToMachineFrame, { type: 'prefs-event' }>;

export class PhonePrefsRelayClient {
  private queue: Promise<void> = Promise.resolve();
  private off: (() => void) | null = null;

  constructor(
    private readonly directory: PrefsRelayDirectory,
    private readonly deps: RelayDeps,
  ) {}

  start(): void {
    this.off = this.directory.on('prefs-event', (frame) => {
      this.queue = this.queue.then(() => this.handle(frame));
    });
  }

  stop(): void {
    this.off?.();
    this.off = null;
  }

  /** Settles when every queued box has been handled (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private async handle(frame: PrefsEvent): Promise<void> {
    const outcome = await applyRelayedPrefs(frame, this.deps);
    if (outcome.kind === 'rejected') console.warn(`[push] relayed prefs from phone ${frame.clientId} rejected: ${outcome.reason}`);
    if (outcome.kind === 'failed') console.warn(`[push] relayed prefs from phone ${frame.clientId} not applied, retried on reconnect: ${outcome.reason}`);
    if (shouldAck(outcome)) this.directory.send({ type: 'prefs-ack', id: frame.id, clientId: frame.clientId });
  }
}
