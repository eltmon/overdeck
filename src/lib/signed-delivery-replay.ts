/**
 * Replay guard for signed webhook deliveries (PAN-5701).
 *
 * A GitHub `X-Hub-Signature-256` covers the body only and carries no timestamp. Anyone who
 * captures one signed delivery (a smee channel, a leaked inbox URL) can therefore send it again,
 * and the signature still verifies. The `X-GitHub-Delivery` and `X-GitHub-Event` headers are not
 * signed, so a replay can change them; the key here is a SHA-256 of a scope and the raw signed
 * body, which a replay cannot change without breaking the signature.
 *
 * Each scope has its own guard, file, window and cap (REPLAY_SCOPES), so busy GitHub webhook
 * traffic cannot evict trigger keys. Within a scope the protection is bounded by volume as well
 * as by time: past `maxKeys` accepted deliveries inside the window the oldest keys go first, and
 * a replay of an evicted body is accepted again. Without a signed timestamp in the body this is
 * a window, never a full defence; the GitHub webhook route adds a check on the body's own signed
 * timestamps (webhook-freshness.ts).
 *
 * Storage is an append-only JSONL file (`{"k":key,"at":ms}` per accepted delivery, mode 0600), so
 * a delivery appends one line; the file is rewritten only to compact it. A missing file reads as
 * empty, and so does a corrupt line. Any other read error (EACCES, EIO) leaves the guard in memory
 * only, writing nothing, so a good file is never overwritten.
 *
 * Use: `claim` before acting, then `confirm` once the work succeeded or `release` when it was
 * refused or failed. `claim` answers `duplicate` for a confirmed key (answer success, do nothing)
 * and `in-flight` while another copy is still being handled (answer 503 so the sender retries).
 * It checks and reserves with no await in between, so concurrent copies cannot both pass.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from './paths.js';

export interface ReplayScopeConfig {
  /** File in the Overdeck home. */
  readonly filename: string;
  readonly windowMs: number;
  readonly maxKeys: number;
}

const HOUR = 3_600_000;

export const REPLAY_SCOPES = {
  /**
   * Trigger hooks and the directory inbox. Accepted deliveries are rate-limited per trigger
   * (deliver.ts), so 5,000 covers the window for typical use.
   */
  triggers: { filename: 'webhook-replays-triggers.jsonl', windowMs: 7 * 24 * HOUR, maxKeys: 5_000 },
  /**
   * POST /api/webhooks/github. Refuses bodies whose signed timestamps are older than 24 hours
   * (webhook-freshness.ts), so the window only needs to cover that, with margin.
   */
  githubWebhook: { filename: 'webhook-replays-github.jsonl', windowMs: 25 * HOUR, maxKeys: 20_000 },
} as const satisfies Record<string, ReplayScopeConfig>;

export type ReplayScope = keyof typeof REPLAY_SCOPES;
export type ReplayClaim = 'claimed' | 'duplicate' | 'in-flight';

/** The replay key for one signed body: SHA-256 over `scope`, a NUL, and the raw bytes. */
export function signedDeliveryKey(scope: string, rawBody: Buffer | string): string {
  return createHash('sha256').update(scope).update('\0').update(rawBody).digest('hex');
}

export class SignedReplayGuard {
  private loaded: Promise<Map<string, number>> | null = null;
  private readonly inFlight = new Set<string>();
  private writes: Promise<unknown> = Promise.resolve();
  private lines = 0;
  private diskDisabled = false;

  constructor(
    private readonly config: ReplayScopeConfig,
    private readonly path: () => string = () => join(getOverdeckHome(), config.filename),
    private readonly warn: (line: string) => void = (line) => console.warn(line),
  ) {}

  private load(): Promise<Map<string, number>> {
    this.loaded ??= (async () => {
      const accepted = new Map<string, number>();
      let text: string;
      try {
        text = await readFile(this.path(), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.diskDisabled = true;
          this.warn(`[replay] cannot read ${this.config.filename} (${(error as NodeJS.ErrnoException).code ?? 'error'}); keeping replay keys in memory only`);
        }
        return accepted;
      }
      for (const line of text.split('\n')) {
        if (!line) continue;
        this.lines++;
        try {
          const entry = JSON.parse(line) as { k?: unknown; at?: unknown };
          if (typeof entry.k === 'string' && typeof entry.at === 'number') {
            accepted.delete(entry.k);
            accepted.set(entry.k, entry.at);
          }
        } catch {
          // A torn or corrupt line (a crash mid-append) is skipped.
        }
      }
      return accepted;
    })();
    return this.loaded;
  }

  async claim(key: string, now: number): Promise<ReplayClaim> {
    const accepted = await this.load();
    if (this.inFlight.has(key)) return 'in-flight';
    const at = accepted.get(key);
    if (at !== undefined && now - at < this.config.windowMs) return 'duplicate';
    this.inFlight.add(key);
    return 'claimed';
  }

  /** Drops a reservation whose delivery was refused or failed, so a retry runs. */
  release(key: string): void {
    this.inFlight.delete(key);
  }

  /** Records a delivery whose work succeeded. */
  async confirm(key: string, now: number): Promise<void> {
    const accepted = await this.load();
    this.inFlight.delete(key);
    accepted.delete(key);
    accepted.set(key, now);
    // A Map keeps insertion order and confirm re-inserts, so expired and over-cap keys are at the front.
    for (const [oldKey, at] of accepted) {
      if (now - at < this.config.windowMs && accepted.size <= this.config.maxKeys) break;
      accepted.delete(oldKey);
    }
    if (this.diskDisabled) return;
    const compact = this.lines + 1 > 2 * accepted.size + 1_000;
    const snapshot = compact ? [...accepted] : null;
    const write = this.writes.then(async () => {
      const path = this.path();
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      if (!snapshot) {
        await appendFile(path, `${JSON.stringify({ k: key, at: now })}\n`, { mode: 0o600 });
        this.lines++;
        return;
      }
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, snapshot.map(([k, at]) => `${JSON.stringify({ k, at })}\n`).join(''), { mode: 0o600 });
        await rename(temp, path);
        this.lines = snapshot.length;
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    });
    this.writes = write.catch(() => undefined);
    await write;
  }
}

const shared = new Map<ReplayScope, SignedReplayGuard>();

/** The process-wide guard for one scope. */
export function sharedSignedReplayGuard(scope: ReplayScope): SignedReplayGuard {
  let guard = shared.get(scope);
  if (!guard) {
    guard = new SignedReplayGuard(REPLAY_SCOPES[scope]);
    shared.set(scope, guard);
  }
  return guard;
}
