/**
 * Replay guard for signed webhook deliveries (PAN-5701).
 *
 * A GitHub `X-Hub-Signature-256` covers the body only and carries no timestamp. Anyone who
 * captures one signed delivery (a smee channel, a leaked inbox URL) can therefore send it again,
 * and the signature still verifies. The `X-GitHub-Delivery` and `X-GitHub-Event` headers are not
 * signed, so a replay can change them; the key here is a SHA-256 of a scope and the raw signed
 * body, which a replay cannot change without breaking the signature.
 *
 * The guard remembers accepted deliveries for REPLAY_WINDOW_MS (at most REPLAY_MAX_KEYS), in
 * `${OVERDECK_HOME}/webhook-replays.json` (mode 0600), so a dashboard restart does not reopen the
 * window. A replay after the window is accepted again: without a signed timestamp this is a
 * window, never a full defence.
 *
 * Use: `claim` before acting (false ⇒ a duplicate: answer success and do nothing), then `confirm`
 * once the delivery is accepted or `release` when it was refused, so a genuine retry still runs.
 * `forget` drops a confirmed key whose detached work failed, so a manual redelivery runs.
 * `claim` checks and reserves with no await in between, so concurrent copies of one delivery
 * cannot both pass.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from './paths.js';

export const SIGNED_REPLAY_FILENAME = 'webhook-replays.json';
export const REPLAY_WINDOW_MS = 7 * 24 * 3_600_000;
export const REPLAY_MAX_KEYS = 5_000;

interface ReplayFile {
  v: 1;
  accepted: Array<{ key: string; at: number }>;
}

/** The replay key for one signed body: SHA-256 over `scope`, a NUL, and the raw bytes. */
export function signedDeliveryKey(scope: string, rawBody: Buffer | string): string {
  return createHash('sha256').update(scope).update('\0').update(rawBody).digest('hex');
}

export class SignedReplayGuard {
  private loaded: Promise<Map<string, number>> | null = null;
  private readonly inFlight = new Set<string>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), SIGNED_REPLAY_FILENAME)) {}

  private load(): Promise<Map<string, number>> {
    this.loaded ??= (async () => {
      try {
        const file = JSON.parse(await readFile(this.path(), 'utf8')) as Partial<ReplayFile>;
        const entries = Array.isArray(file.accepted) ? file.accepted : [];
        return new Map(entries.filter((e) => typeof e?.key === 'string' && typeof e?.at === 'number').map((e) => [e.key, e.at]));
      } catch {
        return new Map<string, number>();
      }
    })();
    return this.loaded;
  }

  /** True when `key` was not seen within the window and is now reserved; false for a duplicate. */
  async claim(key: string, now: number): Promise<boolean> {
    const accepted = await this.load();
    const at = accepted.get(key);
    if (this.inFlight.has(key) || (at !== undefined && now - at < REPLAY_WINDOW_MS)) return false;
    this.inFlight.add(key);
    return true;
  }

  /** Drops a reservation whose delivery was refused. */
  release(key: string): void {
    this.inFlight.delete(key);
  }

  /** Records an accepted delivery. */
  async confirm(key: string, now: number): Promise<void> {
    const accepted = await this.load();
    this.inFlight.delete(key);
    accepted.delete(key);
    accepted.set(key, now);
    await this.persist(accepted, now);
  }

  /** Drops a confirmed key whose work failed, so a redelivery runs. */
  async forget(key: string, now: number): Promise<void> {
    const accepted = await this.load();
    this.inFlight.delete(key);
    if (accepted.delete(key)) await this.persist(accepted, now);
  }

  private async persist(accepted: Map<string, number>, now: number): Promise<void> {
    for (const [key, at] of accepted) if (now - at >= REPLAY_WINDOW_MS) accepted.delete(key);
    // A Map keeps insertion order, and confirm re-inserts, so the oldest keys go first.
    while (accepted.size > REPLAY_MAX_KEYS) {
      const oldest = accepted.keys().next().value;
      if (oldest === undefined) break;
      accepted.delete(oldest);
    }
    const body: ReplayFile = { v: 1, accepted: [...accepted].map(([key, at]) => ({ key, at })) };
    const write = this.writes.then(async () => {
      const path = this.path();
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
        await rename(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    });
    this.writes = write.catch(() => undefined);
    await write;
  }
}

let shared: SignedReplayGuard | null = null;

/** The process-wide guard: the trigger hooks, the directory inbox and the GitHub webhook route share one file. */
export function sharedSignedReplayGuard(): SignedReplayGuard {
  shared ??= new SignedReplayGuard();
  return shared;
}
