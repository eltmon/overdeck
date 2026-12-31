/**
 * Socket generations for WsTransport (PAN-5767).
 *
 * Effect's socket protocol reconnects silently after a failed open
 * (`retryTransientErrors`), and up to 4.0.0-beta.73 also after a ping timeout, so
 * a stream request sent on the closed socket never got an Exit. Since 4.2.2 a
 * ping timeout fails the open requests, as a server close does (PAN-4551).
 * This tracker decides which in-flight attempts were sent on a socket that has
 * since closed. A write while the socket is down waits for the next open
 * (Socket.js `latch.whenOpen`), so such an attempt belongs to the next
 * generation and is never restarted.
 */
export interface TrackedAttempt {
  /** Called at most once, synchronously, from `onConnect`. Must not throw. */
  readonly orphan: () => void
}

export class SocketGenerationTracker {
  private openGeneration = 0
  private connected = false
  private readonly attempts = new Map<TrackedAttempt, number>()
  private readonly openWaiters = new Set<() => void>()
  private readonly closeWaiters = new Set<() => void>()

  /** The attempt is about to send its request. */
  begin(attempt: TrackedAttempt): void {
    this.attempts.set(attempt, this.connected ? this.openGeneration : this.openGeneration + 1)
  }

  /** The attempt ended (data stream finished, failed, interrupted, or orphaned). Idempotent. */
  end(attempt: TrackedAttempt): void {
    this.attempts.delete(attempt)
  }

  /** RpcClient.ConnectionHooks.onDisconnect — every socket cycle end, including failed opens. */
  onDisconnect(): void {
    this.connected = false
    for (const wake of [...this.closeWaiters]) {
      this.closeWaiters.delete(wake)
      wake()
    }
  }

  /** True while a socket is open. */
  get isOpen(): boolean {
    return this.connected
  }

  /** Calls `wake` once, when the socket that is open now closes (PAN-7164). Returns the canceller. */
  onNextClose(wake: () => void): () => void {
    this.closeWaiters.add(wake)
    return () => {
      this.closeWaiters.delete(wake)
    }
  }

  /** RpcClient.ConnectionHooks.onConnect — every successful open. Returns how many attempts it orphaned. */
  onConnect(): number {
    this.openGeneration += 1
    this.connected = true
    let orphaned = 0
    for (const [attempt, generation] of [...this.attempts]) {
      if (generation >= this.openGeneration) continue
      this.attempts.delete(attempt)
      orphaned += 1
      try {
        attempt.orphan()
      } catch {
        /* non-fatal: one bad callback must not stop the other restarts */
      }
    }
    for (const wake of [...this.openWaiters]) {
      this.openWaiters.delete(wake)
      try {
        wake()
      } catch {
        /* non-fatal: one bad callback must not stop the other wake-ups */
      }
    }
    return orphaned
  }

  /** Calls `wake` once, on the next successful open (PAN-6645). Returns the canceller. */
  onNextOpen(wake: () => void): () => void {
    this.openWaiters.add(wake)
    return () => {
      this.openWaiters.delete(wake)
    }
  }

  /** Waiting wake-ups — for tests. */
  get waiting(): number {
    return this.openWaiters.size
  }

  /** Live attempt count — for tests. */
  get size(): number {
    return this.attempts.size
  }
}
