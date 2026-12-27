/**
 * The integration handler registry: one handler per provider (PAN-6146 WI-5, FR-6).
 *
 * A handler executes the `run` effects of one provider's delegation commands. The intake records
 * every `dashboard` effect itself, and records `run` effects too when no handler is registered, so an
 * event is never nacked for lack of a handler (D-9). A handler's optional `install(view)` supplies the
 * per-installation capabilities and project; without one every command is a `dashboard` command
 * (D-8). An optional `recorded` hears about each `dashboard` effect the intake stored (PAN-6601 D-4).
 * PAN-6147 registers the Linear handler here before boot starts the intake.
 */
import type { DelegationCapabilities, DelegationEffect, DelegationProvider, IntegrationInstallView } from '@overdeck/contracts';
import type { IntegrationTokens } from './integration-tokens.js';

/**
 * What a handler did with a `run` effect. `done` and `failed` ack the event; `retry` releases its
 * claim and nacks it. `failed.reason` is a fixed code-like string chosen by the handler: it is logged
 * after the ids, so it must never carry provider text, a name or a token (D-15).
 */
export type IntegrationHandlerOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'retry'; readonly retryAfterSeconds: number }
  | { readonly kind: 'failed'; readonly reason: string };

export interface IntegrationHandlerContext {
  readonly install: IntegrationInstallView;
  readonly tokens: IntegrationTokens | null;
  readonly now: number;
}

export type IntegrationInstallOptions = {
  readonly capabilities?: DelegationCapabilities;
  readonly project?: string | null;
};

export interface IntegrationHandler {
  readonly provider: DelegationProvider;
  /** Per-installation opt-ins and project (D-8). May be async (PAN-6147 D-16). Absent → { capabilities: {}, project: null }. */
  install?(view: IntegrationInstallView): IntegrationInstallOptions | Promise<IntegrationInstallOptions>;
  /**
   * Called once after the intake recorded a `dashboard` effect of this provider (PAN-6601 D-4), so a
   * provider can say that nothing ran. It must not wait for anything: the intake takes one event at
   * a time, and it acks whatever happens here.
   */
  recorded?(effect: Extract<DelegationEffect, { kind: 'dashboard' }>, context: IntegrationHandlerContext): void;
  /** Called only for `run` effects (D-9). The intake records `dashboard` effects itself. */
  handle(effect: Extract<DelegationEffect, { kind: 'run' }>, context: IntegrationHandlerContext): Promise<IntegrationHandlerOutcome>;
}

export class IntegrationHandlerRegistry {
  private readonly handlers = new Map<DelegationProvider, IntegrationHandler>();

  /** Throws when the provider already has a handler. Returns the unregister function. */
  register(handler: IntegrationHandler): () => void {
    if (this.handlers.has(handler.provider)) throw new Error(`An integration handler for ${handler.provider} is already registered`);
    this.handlers.set(handler.provider, handler);
    return () => {
      if (this.handlers.get(handler.provider) === handler) this.handlers.delete(handler.provider);
    };
  }

  get(provider: DelegationProvider): IntegrationHandler | null {
    return this.handlers.get(provider) ?? null;
  }
}

/** The process registry. PAN-6147 registers the Linear handler here before boot starts the intake. */
export const integrationHandlers = new IntegrationHandlerRegistry();
