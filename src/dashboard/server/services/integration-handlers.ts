/**
 * The integration handler registry: one handler per provider (PAN-6146 WI-5, FR-6).
 *
 * A handler executes the `run` effects of one provider's delegation commands. The intake records
 * every `dashboard` effect itself, and records `run` effects too when no handler is registered, so an
 * event is never nacked for lack of a handler (D-9). A handler's optional `install(view)` supplies the
 * per-installation capabilities and project; without one every command is a `dashboard` command
 * (D-8). An optional `recorded` hears about each `dashboard` effect the intake stored (PAN-6601 D-4).
 * PAN-6147 registers the Linear handler here before boot starts the intake.
 *
 * PAN-7881: `handle` takes a `Passed`, which only the approval gate makes. For a message of somebody else
 * the intake asks its `door` what it is, and the gate keeps it. When the owner approves it, `approved` of the
 * door hands it on.
 */
import type { ChatFileRef, DelegationCapabilities, DelegationCommand, DelegationEffect, DelegationProvider, IntegrationInstallView } from '@overdeck/contracts';
import type { ForeignCommentRef } from '../../../lib/overdeck/foreign-message-records.js';
import type { AnswerFile, PostFilesHow } from './approval-answer-files.js';
import type { ApprovedMessage, GateDoor, GateStatus, Passed, WrittenMessage } from './approval-gate.js';
import type { ChatFileLoader } from './chat-files.js';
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

/** What the gate needs of one service. `intakeDoor` adds the install and the tokens. */
export interface HandlerDoor {
  /** What the command would do, for the gate. It changes nothing and asks no model. Throws what a later try may not meet. */
  written(command: DelegationCommand, context: IntegrationHandlerContext): Promise<WrittenMessage>;
  /** Posts a text of the gate where the command was written. */
  tell(command: DelegationCommand, text: string, context: IntegrationHandlerContext): Promise<void>;
  /** Hears how far the command is, and shows it in one line while it waits (PAN-8249). Absent: `tell` posts that it waits. */
  status?(command: DelegationCommand, status: GateStatus, text: string): Promise<void>;
  /** The tracker comments that hold the words (PAN-7937). Absent where the service is no tracker. */
  comments?(command: DelegationCommand): readonly ForeignCommentRef[];
  current(command: DelegationCommand, context: IntegrationHandlerContext): ReturnType<GateDoor<DelegationCommand>['current']>;
  /** Hands on a message that the owner let through, with the text the owner saw. */
  approved(command: DelegationCommand, as: ApprovedMessage, passed: Passed, context: IntegrationHandlerContext): ReturnType<GateDoor<DelegationCommand>['run']>;
  /** Posts an answer that the owner let through. Absent where no answer of a model is posted. */
  postAnswer?(command: DelegationCommand, text: string, context: IntegrationHandlerContext): Promise<void>;
  /**
   * Posts the files of such an answer where `postAnswer` posts the text (PAN-8250). It calls `arrived` once for each file
   * that the place has, and throws `AnswerFilesRefused` when the service does not allow files.
   */
  postFiles?(command: DelegationCommand, files: readonly AnswerFile[], how: PostFilesHow, context: IntegrationHandlerContext): Promise<void>;
  /** Whether a second try of such a failed post cannot post it twice (PAN-8465). Absent: never. */
  mayRepeat?(error: unknown, what: 'text' | 'files'): boolean;
  /** Loads one file of the command (PAN-7891). Absent where the service brings only their number. */
  loadFile?(command: DelegationCommand, ref: ChatFileRef): ReturnType<ChatFileLoader>;
}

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
  /** Called once when the message waits at the approval gate (PAN-8485). It must not wait for anything, as `recorded`. */
  waits?(command: DelegationCommand): void;
  /** Called only for `run` effects (D-9). The intake records `dashboard` effects itself. */
  handle(effect: Extract<DelegationEffect, { kind: 'run' }>, context: IntegrationHandlerContext, passed: Passed): Promise<IntegrationHandlerOutcome>;
  /** How the approval gate talks to the service about a message of somebody else. */
  readonly door: HandlerDoor;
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
