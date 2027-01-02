/**
 * The machine-side integration intake (PAN-6146 WI-6, FR-1, FR-6, Epic AC-2).
 *
 * The overdeck.ai directory forwards each verified provider event (PAN-6140) as an
 * `integration-event` frame sealed to this machine's key, and holds it until the machine answers
 * `integration-ack` or `integration-nack`. `IntegrationIntake` subscribes before the directory
 * socket opens (D-11) and runs the frames through one promise queue (D-10). `receiveIntegration`
 * turns one frame into one answer:
 *
 *   open the box → parse → known provider → not stale (D-7) → install from the cache → target
 *   machine → decodeDelegation (PAN-6506) → refetch once before a refusal (D-16) → claim in the
 *   ledger (D-4) → the approval gate and then the handler for `run` effects, recorder for the rest
 *   (D-9), then the handler's `recorded` hook (PAN-6601 D-4) → ack, or release + nack.
 *
 * The gate (PAN-7881) keeps what somebody other than the owner wrote; the owner is the person who
 * connected the service. A message that waits is acked, because it now runs from the gate's own row
 * (`intakeDoor`), and the directory holds an event for 24 hours only.
 *
 * Dedupe is by delegation key, so a held event re-sent after a lost ack and a provider retry with a
 * new delivery id are both duplicates (D-3). What is acked and what is nacked follows D-5; the
 * machine-level rejection codes follow D-6. Every frame logs one line with ids and an outcome code
 * only, never a body, a name, a text or a token (D-15).
 */
import {
  DELEGATION_PROVIDERS,
  INTEGRATION_HOLD_MS,
  decodeDelegation,
  delegationKey,
  type DelegationCommand,
  type DelegationDecodeResult,
  type DelegationEffect,
  type DelegationInstall,
  type DelegationProvider,
  type DirectoryToMachineFrame,
  type InboundDelegationAction,
  type IntegrationInstallView,
} from '@overdeck/contracts';
import type { MachineKeyPair } from '../../../lib/anywhere/machine-key.js';
import { openSealed } from '../../../lib/anywhere/sealed-box.js';
import type { AnswerFile, PostFilesHow } from './approval-answer-files.js';
import { type ApprovalGate, type GateDoor, isPassed } from './approval-gate.js';
import { chatFileKey, chatFileRefs } from './chat-files.js';
import type { HandlerDoor, IntegrationHandler, IntegrationHandlerContext, IntegrationHandlerOutcome, IntegrationHandlerRegistry } from './integration-handlers.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { IntegrationLedgerStore, IntakeRejectionCode, RecordedRequest } from './integration-ledger.js';
import type { IntegrationDirectoryPort } from './integration-requests.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { asOutsideRequest } from './outside-request.js';

export type IntakeAnswer = { readonly kind: 'ack' } | { readonly kind: 'nack'; readonly retryAfterSeconds: number };

export interface IntakeDeps {
  keyPair(): Promise<MachineKeyPair>;
  environmentId(): Promise<string>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly ledger: IntegrationLedgerStore;
  readonly handlers: Pick<IntegrationHandlerRegistry, 'get'>;
  readonly tokens: IntegrationTokens | null;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  now(): number;
  /** Default `console.log`. */
  readonly log?: (line: string) => void;
}

export type IntegrationEventFrame = Extract<DirectoryToMachineFrame, { type: 'integration-event' }>;

/** An envelope received longer ago than the directory holds events, plus 5 minutes, is stale (D-7). */
export const STALE_AFTER_MS = INTEGRATION_HOLD_MS + 300_000;
/** Answer when the installs cache cannot be read (D-5). */
export const CACHE_UNAVAILABLE_RETRY_SECONDS = 60;
/** Answer when a handler threw or a ledger write failed (D-5). */
export const LOCAL_FAILURE_RETRY_SECONDS = 300;

const ACK: IntakeAnswer = { kind: 'ack' };
const SAFE_ID = /^[0-9A-Za-z_-]{1,64}$/;
const SAFE_REASON = /^[a-z0-9_-]{1,64}$/i;

function nack(retryAfterSeconds: number): IntakeAnswer {
  return { kind: 'nack', retryAfterSeconds };
}

/** The handler's retry delay, clamped to the 60–3600 s the directory accepts. */
export function clampRetrySeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return LOCAL_FAILURE_RETRY_SECONDS;
  return Math.min(3600, Math.max(60, Math.round(seconds)));
}

function isProvider(value: unknown): value is DelegationProvider {
  return typeof value === 'string' && (DELEGATION_PROVIDERS as readonly string[]).includes(value);
}

function requestOf(effect: DelegationEffect, now: number): RecordedRequest {
  const { command } = effect;
  return {
    at: now,
    deliveryId: command.event.deliveryId,
    provider: command.provider,
    installationId: command.installationId,
    // decodeDelegation never yields the outbound `progress` action.
    action: command.action as InboundDelegationAction,
    disposition: effect.kind,
    actorId: command.actorId,
    subject: command.subject,
  };
}

type Decision =
  | { readonly kind: 'cache_unavailable' }
  | { readonly kind: 'refused'; readonly code: 'unknown_install' | 'wrong_machine' }
  | { readonly kind: 'decoded'; readonly view: IntegrationInstallView; readonly handler: IntegrationHandler | null; readonly result: DelegationDecodeResult };

/** Steps 5-7: the install, the target machine, then decodeDelegation against the install's allowlist (D-8). */
async function decide(
  envelope: object,
  provider: DelegationProvider,
  workspaceId: string,
  deps: IntakeDeps,
  fresh: boolean,
): Promise<Decision> {
  let view: IntegrationInstallView | null;
  try {
    view = await deps.installs.get(provider, workspaceId, fresh ? { fresh: true } : undefined);
  } catch {
    return { kind: 'cache_unavailable' };
  }
  if (view === null) return { kind: 'refused', code: 'unknown_install' };
  if (view.environmentId !== (await deps.environmentId())) return { kind: 'refused', code: 'wrong_machine' };
  const handler = deps.handlers.get(provider);
  const options = (await handler?.install?.(view)) ?? {};
  const install: DelegationInstall = {
    provider: view.provider,
    installationId: view.workspaceId,
    capabilities: options.capabilities ?? {},
    project: options.project ?? null,
    allowedActorIds: [view.installer.id, ...view.allowlist.map((user) => user.id)],
  };
  return { kind: 'decoded', view, handler, result: decodeDelegation(envelope, install) };
}

function refusesFinally(decision: Decision): boolean {
  return decision.kind === 'refused' || (decision.kind === 'decoded' && !decision.result.ok && decision.result.code === 'actor_not_allowed');
}

/** The door of one provider at the approval gate. It reads the install freshly, because the list may have changed while the message waited. */
export function intakeDoor(provider: DelegationProvider, door: HandlerDoor, deps: Pick<IntakeDeps, 'installs' | 'tokens' | 'now'>): GateDoor<DelegationCommand> {
  const { comments, loadFile, status } = door;
  const contextOf = async ({ installationId }: DelegationCommand): Promise<IntegrationHandlerContext> => {
    const install = await deps.installs.get(provider, installationId);
    if (install === null) throw new Error('the service is not connected any more');
    return { install, tokens: deps.tokens, now: deps.now() };
  };
  const allows = async ({ installationId }: DelegationCommand, personId: string): Promise<boolean> => {
    const install = await deps.installs.get(provider, installationId, { fresh: true });
    return install !== null && [install.installer, ...install.allowlist].some(({ id }) => id === personId);
  };
  return {
    name: provider,
    account: ({ installationId }) => installationId,
    allowed: (command) => allows(command, command.actorId),
    allows,
    tell: async (command, text) => door.tell(command, text, await contextOf(command)),
    current: async (command) => door.current(command, await contextOf(command)),
    run: async (command, as, passed) => {
      const context = await contextOf(command);
      return asOutsideRequest(`a request from ${provider}`, () => door.approved(command, as, passed, context));
    },
    ...(comments === undefined ? {} : { comments }),
    // Only where the service has it: else the gate would never use `tell`.
    ...(status === undefined ? {} : { status }),
    ...(door.postAnswer === undefined ? {} : { postAnswer: async (command: DelegationCommand, text: string) => door.postAnswer?.(command, text, await contextOf(command)) }),
    ...(door.postFiles === undefined ? {} : { postFiles: async (command: DelegationCommand, files: readonly AnswerFile[], how: PostFilesHow) => door.postFiles?.(command, files, how, await contextOf(command)) }),
    ...(door.mayRepeat === undefined ? {} : { mayRepeat: (error: unknown, what: 'text' | 'files') => door.mayRepeat!(error, what) }),
    ...(loadFile === undefined ? {} : { files: { key: ({ installationId, event }: DelegationCommand) => chatFileKey(provider, installationId, event.id), refs: chatFileRefs, load: loadFile } }),
  };
}

/** One frame → one answer. Never throws. */
export async function receiveIntegration(frame: IntegrationEventFrame, deps: IntakeDeps): Promise<IntakeAnswer> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const provider = isProvider(frame.provider) ? frame.provider : 'unknown';
  const eventId = typeof frame.eventId === 'string' && SAFE_ID.test(frame.eventId) ? frame.eventId : 'invalid-id';
  const say = (outcome: string) => log(`[integrations] ${provider} ${eventId} ${outcome}`);
  const now = deps.now();

  const refuse = async (code: IntakeRejectionCode, answer: IntakeAnswer): Promise<IntakeAnswer> => {
    try {
      await deps.ledger.reject({ at: now, deliveryId: eventId, code });
    } catch {
      say(`${code} (audit write failed)`);
      return answer;
    }
    say(code);
    return answer;
  };

  try {
    // 1-2. Open the box and parse the envelope.
    const opened = typeof frame.sealed === 'string' ? openSealed(Buffer.from(frame.sealed, 'base64'), await deps.keyPair()) : null;
    if (opened === null) return await refuse('unopenable', ACK);
    let envelope: unknown;
    try {
      envelope = JSON.parse(opened.toString('utf8'));
    } catch {
      return await refuse('unopenable', ACK);
    }
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return await refuse('unopenable', ACK);

    // 3. A provider this machine knows.
    if (!isProvider(frame.provider)) return await refuse('unknown_provider', ACK);

    // 4. Not older than the directory's hold (D-7). A non-number falls through to decodeDelegation ('malformed').
    const receivedAt = (envelope as Record<string, unknown>)['receivedAt'];
    if (typeof receivedAt === 'number' && receivedAt < now - STALE_AFTER_MS) return await refuse('stale', ACK);

    // 5-7, then 7a: a refusal is final only on a list fetched after the frame arrived (D-16).
    let decision = await decide(envelope, frame.provider, frame.workspaceId, deps, false);
    if (refusesFinally(decision)) decision = await decide(envelope, frame.provider, frame.workspaceId, deps, true);
    if (decision.kind === 'cache_unavailable') return await refuse('cache_unavailable', nack(CACHE_UNAVAILABLE_RETRY_SECONDS));
    if (decision.kind === 'refused') return await refuse(decision.code, ACK);

    // 7b. Claim: the key is seen once the file is in place (D-4, D-17).
    const { view, handler, result } = decision;
    let effects: readonly DelegationEffect[];
    try {
      effects = await deps.ledger.apply(result, now);
    } catch {
      say('ledger_write_failed');
      return nack(LOCAL_FAILURE_RETRY_SECONDS);
    }

    // 8. A rejection or a duplicate: nothing to run.
    const effect = effects[0];
    if (effect === undefined) {
      say(result.ok ? 'duplicate' : result.code);
      return ACK;
    }

    // 9. Record what does not run (D-9); hand `run` effects to the provider's handler.
    if (effect.kind === 'dashboard' || handler === null) {
      try {
        await deps.ledger.record(requestOf(effect, now));
      } catch {
        await deps.ledger.release(delegationKey(effect.command)).catch(() => undefined);
        say('ledger_write_failed');
        return nack(LOCAL_FAILURE_RETRY_SECONDS);
      }
      say(effect.kind === 'dashboard' ? 'dashboard' : 'recorded');
      if (effect.kind === 'dashboard') {
        // PAN-6601 D-4: the request is stored, so a hook that throws changes nothing here.
        try {
          handler?.recorded?.(effect, { install: view, tokens: deps.tokens, now });
        } catch {
          say('recorded_hook_failed');
        }
      }
      return ACK;
    }
    let outcome: IntegrationHandlerOutcome;
    try {
      const request = handler;
      const { command } = effect;
      const context: IntegrationHandlerContext = { install: view, tokens: deps.tokens, now };
      const answer = await asOutsideRequest(`a request from ${request.provider}`, async () => {
        const admission = await deps.gate.admit({
          door: request.provider,
          eventKey: delegationKey(command),
          payload: command,
          writer: { id: command.actorId, name: view.allowlist.find(({ id }) => id === command.actorId)?.name ?? null },
          owner: view.installer,
          read: () => request.door.written(command, context),
        });
        if (!isPassed(admission)) {
          if (!('waits' in admission)) return admission.refused;
          try {
            request.waits?.(command);
          } catch {
            // The gate has the message, so the event must not come again.
            say('waits_hook_failed');
          }
          return 'waits';
        }
        return request.handle(effect, context, admission);
      });
      if (typeof answer === 'string') {
        say(answer);
        return ACK;
      }
      outcome = answer;
    } catch {
      outcome = { kind: 'retry', retryAfterSeconds: LOCAL_FAILURE_RETRY_SECONDS };
    }
    if (outcome.kind === 'done') {
      say('run');
      return ACK;
    }
    if (outcome.kind === 'failed') {
      say(`failed ${SAFE_REASON.test(outcome.reason) ? outcome.reason : 'unspecified'}`);
      return ACK;
    }
    await deps.ledger.release(delegationKey(effect.command)).catch(() => undefined);
    say('retry');
    return nack(clampRetrySeconds(outcome.retryAfterSeconds));
  } catch {
    // A local failure (key unreadable, environment identity unreadable): let the directory re-send.
    say('local_failure');
    return nack(LOCAL_FAILURE_RETRY_SECONDS);
  }
}

/** Subscribes to `integration-event` and answers each frame in arrival order (D-10). */
export class IntegrationIntake {
  private queue: Promise<void> = Promise.resolve();
  private off: (() => void) | null = null;
  private doors: (() => void)[] = [];

  constructor(
    private readonly directory: IntegrationDirectoryPort,
    private readonly deps: IntakeDeps,
  ) {}

  start(): void {
    if (this.off) return;
    for (const provider of DELEGATION_PROVIDERS) {
      const handler = this.deps.handlers.get(provider);
      if (handler) this.doors.push(this.deps.gate.register(intakeDoor(provider, handler.door, this.deps)));
    }
    this.off = this.directory.on('integration-event', (frame) => {
      this.queue = this.queue.then(() => this.handle(frame));
    });
  }

  stop(): void {
    this.off?.();
    this.off = null;
    for (const door of this.doors.splice(0)) door();
  }

  /** Settles when every queued frame has been answered (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private async handle(frame: IntegrationEventFrame): Promise<void> {
    const answer = await receiveIntegration(frame, this.deps);
    // A false send (socket dropped) is fine: the directory re-sends the held event after the next
    // welcome, and the ledger answers it as a duplicate.
    if (answer.kind === 'ack') this.directory.send({ type: 'integration-ack', eventId: frame.eventId });
    else this.directory.send({ type: 'integration-nack', eventId: frame.eventId, retryAfterSeconds: answer.retryAfterSeconds });
  }
}
