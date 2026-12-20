/**
 * The one end path of a shutdown (PAN-5342, D-9, D-10).
 *
 * Cancel (in the dashboard that runs the drain) and dashboard boot (after a
 * reboot, a `pan up`, or a crash mid-drain) both call `endShutdown(record)`: it
 * deletes the record, which reopens every admission door, then seeds the
 * PAN-5091 resume offer with every session the drain stopped. The recovery
 * service sorts them (`restart-recovery/shutdown-stopped.ts`): interrupted
 * work, open idle conversations as their own group, and settled conversations,
 * which are only counted (PAN-6884).
 */
import {
  deleteShutdownRecord,
  type ShutdownRecord,
  type ShutdownStoppedSession,
} from '../../../../lib/shutdown/drain-record.js';

export interface EndShutdownDeps {
  readonly deleteRecord: () => Promise<void>;
  readonly seedShutdownOffer: (sessions: readonly ShutdownStoppedSession[]) => void | Promise<void>;
}

/** Lazy: the recovery service is a heavy graph, and the drain must not import it at load. */
export async function seedShutdownOfferLazily(sessions: readonly ShutdownStoppedSession[]): Promise<void> {
  const { seedShutdownOffer } = await import('../backend-restart-recovery.js');
  seedShutdownOffer(sessions);
}

const defaultEndDeps: EndShutdownDeps = {
  deleteRecord: deleteShutdownRecord,
  seedShutdownOffer: seedShutdownOfferLazily,
};

/** Answers how many sessions the drain stopped. */
export async function endShutdown(record: ShutdownRecord, overrides: Partial<EndShutdownDeps> = {}): Promise<number> {
  const deps = { ...defaultEndDeps, ...overrides };
  await deps.deleteRecord();
  const stopped = record.stopped ?? [];
  try {
    await deps.seedShutdownOffer(stopped);
  } catch (err) {
    console.warn('[shutdown] could not seed the resume offer:', err instanceof Error ? err.message : err);
  }
  return stopped.length;
}
