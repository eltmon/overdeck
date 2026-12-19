/**
 * WsOutageLog (PAN-6720) — one console line per WsTransport outage.
 *
 * After a socket close every subscription retries on its own backoff, and each
 * retry fails at once until the socket reopens (Effect's RpcClient keeps
 * `currentError` until `onOpen`). Logging per retry printed hundreds of lines
 * per sleep/wake. This logs the first failure of an outage, counts the rest,
 * and logs one "reconnected after N s" line when the connection is proven
 * back. One instance per TransportPool (see `outageLogFor`), so an outage
 * survives `resetTransport()`.
 */
export interface WsOutageLogSink {
  warn(message: string): void
  info(message: string): void
}

const consoleSink: WsOutageLogSink = {
  warn: (message) => console.warn(message),
  info: (message) => console.info(message),
}

export class WsOutageLog {
  private outage: { startedAt: number; suppressed: number } | null = null

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sink: WsOutageLogSink = consoleSink,
  ) {}

  /** A subscription attempt failed or exited. Only the first failure of an outage is logged. */
  recordFailure(detail: string): void {
    if (this.outage) {
      this.outage.suppressed += 1
      return
    }
    this.outage = { startedAt: this.now(), suppressed: 0 }
    this.sink.warn(`[WsTransport] connection lost, retrying subscriptions until it returns: ${detail}`)
  }

  /** RpcClient.ConnectionHooks.onConnect. `reissued` = attempts the silent reconnect orphaned. */
  recordConnected(reissued: number): void {
    if (this.outage) {
      this.close()
      return
    }
    if (reissued > 0) {
      this.sink.warn(`[WsTransport] socket reconnected silently, re-issuing ${reissued} subscription(s)`)
    }
  }

  /** A subscription that had failed received a value again. */
  recordRecovered(): void {
    if (this.outage) this.close()
  }

  get isOpen(): boolean {
    return this.outage !== null
  }

  private close(): void {
    const outage = this.outage!
    this.outage = null
    const seconds = ((this.now() - outage.startedAt) / 1000).toFixed(1)
    this.sink.info(`[WsTransport] reconnected after ${seconds} s (${outage.suppressed} repeated failures not logged)`)
  }
}
