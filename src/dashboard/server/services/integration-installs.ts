/**
 * The machine-side cache of the account's integration installs (PAN-6146 WI-2, FR-4).
 *
 * Every `integration-installs` frame replaces the cache, whichever request it answers: list,
 * allowlist and uninstall all answer with the account's full list. `welcome` and
 * `integration-changed` mark the cache invalid. An empty or invalid cache is filled by one
 * `integration-list` request at a time (single flight). `get(..., { fresh: true })` ignores the cache
 * and sends a new request, because the Worker does not broadcast allowlist edits (PAN-6146 D-16).
 *
 * A failed fetch leaves the cache invalid and rejects the caller with `IntegrationRequestError`.
 */
import type { IntegrationInstallView, IntegrationProvider } from '@overdeck/contracts';
import { requestIntegration, type IntegrationDirectoryPort } from './integration-requests.js';

export class IntegrationInstalls {
  private installs: readonly IntegrationInstallView[] | null = null;
  private inflight: Promise<readonly IntegrationInstallView[]> | null = null;
  private offs: Array<() => void> = [];

  constructor(
    private readonly directory: IntegrationDirectoryPort,
    private readonly request: typeof requestIntegration = requestIntegration,
  ) {}

  /** Subscribes to `integration-installs`, `integration-changed` and `welcome`. */
  start(): void {
    if (this.offs.length > 0) return;
    this.offs.push(
      this.directory.on('integration-installs', (frame) => {
        this.installs = frame.installs;
      }),
      this.directory.on('integration-changed', () => {
        this.installs = null;
      }),
      this.directory.on('welcome', () => {
        this.installs = null;
      }),
    );
  }

  /**
   * Calls `listener` with every list that arrives, and asks for a new one after `welcome` and `integration-changed`,
   * so that an account that went away is seen before it is connected again (PAN-8525). A list that cannot be read
   * reaches nobody. Call after `start()`.
   */
  follow(listener: (installs: readonly IntegrationInstallView[]) => void): void {
    const readAgain = (): void => void this.fetch().catch(() => console.warn('[integrations] the installed accounts could not be read'));
    this.offs.push(
      this.directory.on('integration-installs', (frame) => listener(frame.installs)),
      this.directory.on('integration-changed', readAgain),
      this.directory.on('welcome', readAgain),
    );
  }

  stop(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.installs = null;
  }

  /** The cached list as it is, or null; never sends a frame (PAN-6924: the tracker status reads it on each poll). */
  peek(): readonly IntegrationInstallView[] | null {
    return this.installs;
  }

  /** The cached list, or one `integration-list` request shared by every concurrent caller. */
  list(): Promise<readonly IntegrationInstallView[]> {
    if (this.installs) return Promise.resolve(this.installs);
    if (!this.inflight) {
      const pending = this.fetch().finally(() => {
        if (this.inflight === pending) this.inflight = null;
      });
      this.inflight = pending;
    }
    return this.inflight;
  }

  /** `null` when the account has no such install. `fresh: true` sends a new `integration-list` (D-16). */
  async get(provider: IntegrationProvider, workspaceId: string, options: { fresh?: boolean } = {}): Promise<IntegrationInstallView | null> {
    const installs = options.fresh ? await this.fetch() : await this.list();
    return installs.find((view) => view.provider === provider && view.workspaceId === workspaceId) ?? null;
  }

  private async fetch(): Promise<readonly IntegrationInstallView[]> {
    try {
      const answer = await this.request(this.directory, { type: 'integration-list' });
      this.installs = answer.installs;
      return answer.installs;
    } catch (error) {
      this.installs = null;
      throw error;
    }
  }
}

let current: IntegrationInstalls | null = null;

export function setIntegrationInstalls(v: IntegrationInstalls | null): void {
  current = v;
}

export function currentIntegrationInstalls(): IntegrationInstalls | null {
  return current;
}
