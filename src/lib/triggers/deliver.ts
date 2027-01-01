/**
 * Trigger delivery core (PAN-4648 W-4).
 *
 * `deliverTriggerEvent` takes one webhook request for `/hooks/<id>/<secret>`
 * and either sends one message to a conversation or starts one conversation in
 * a project. Steps run in order and the first refusal ends the run:
 *
 * 1. URL secret: SHA-256 of the presented secret against the stored hash with
 *    `timingSafeEqual`. An unknown id and a wrong secret give the same 404.
 * 2. Signature (`github` / `stripe` / `composio`) over the raw bytes; no signing secret → 503.
 *    A signed body already accepted within the replay window answers 200
 *    `{ duplicate: true }` and does nothing; one still being handled answers
 *    503 (signed-delivery-replay.ts, PAN-5701).
 * 3. Rate limit: 6 starts (project), 60 messages (conversation) or 120 Jira
 *    deliveries (jira, PAN-6508 D-17) per rolling hour, in memory, reset on
 *    restart. Every event under the limit counts. A Jira target then goes to
 *    `deps.delegateJira` with the raw body, whose answer is returned unchanged
 *    (503 "Jira delegation is not running" when the dep is absent); it never
 *    builds an envelope.
 *    The same goes for a rule of a managed bot (PAN-8192) and `deps.startBotRule`, and for the connected apps
 *    (PAN-8197) and `deps.receiveAppEvent`: 60 and 600 an hour.
 * 4. Envelope (envelope.ts).
 * 5. Conversation target: refuse while the conversation has pending input, so a
 *    trigger can never answer a question or approve a permission; then the
 *    message door. Project target: the create door, passing model, harness and
 *    effort only when the record sets them.
 *
 * Step 3 is atomic per process: the rate-limit slot is reserved in the same
 * synchronous block as the check, before any await, so concurrent events
 * cannot overrun the limit. CPU pressure never refuses a delivery (PAN-6599).
 *
 * `findTriggerByUrl` is step 1 on its own, so the route can refuse an unknown
 * URL before it reads a single body byte.
 *
 * Logs name the trigger id and outcome only — never the body or any secret. An
 * id that is not `trg_` plus 12 hex characters is logged as `-`, because it is
 * whatever a caller put in the URL.
 * Server functions arrive through `TriggerDeliveryDeps`, because `src/lib`
 * never imports dashboard server code.
 */
import { timingSafeEqual } from 'node:crypto';
import { signedDeliveryKey, type SignedReplayGuard } from '../signed-delivery-replay.js';
import { buildTriggerEnvelope, type TriggerEnvelopeSource } from './envelope.js';
import { verifyComposioSignature, verifyGitHubSignature, verifyStripeSignature } from './signatures.js';
import { hashUrlSecret, type JiraTriggerTarget, type TriggerRecord } from './store.js';

export const TRIGGER_RATE_WINDOW_MS = 3_600_000;
export const TRIGGER_PROJECT_STARTS_PER_HOUR = 6;
export const TRIGGER_CONVERSATION_MESSAGES_PER_HOUR = 60;
export const TRIGGER_JIRA_EVENTS_PER_HOUR = 120;
/** One address for the apps of all bots. Each rule has its own limit behind it. */
export const TRIGGER_APP_EVENTS_PER_HOUR = 600;
const RATE_LIMIT_RETRY_AFTER_SECONDS = 3_600;
const HOLD_RETRY_AFTER_SECONDS = 300;

export interface TriggerEventInput {
  triggerId: string;
  urlSecret: string;
  headers: Record<string, string | string[] | undefined>; // lower-case names
  rawBody: Buffer;
}

export interface TriggerDeliveryDeps {
  readTriggers(): Promise<TriggerRecord[]>;
  now(): number;
  /** null = conversation not found. */
  pendingInputKinds(conversationName: string): Promise<string[] | null>;
  sendMessage(conversationName: string, message: string): Promise<{ status: number; body: unknown }>;
  startConversation(body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  log?(line: string): void;
  /** PAN-5701: remembers accepted signed bodies, so a replayed delivery does nothing. */
  replayGuard: SignedReplayGuard;
  /** PAN-6508: Jira delegation on the primary dashboard; absent elsewhere. */
  delegateJira?(target: JiraTriggerTarget, rawBody: Buffer): Promise<TriggerDeliveryResult>;
  /** PAN-8192: the rules of the managed bots on the primary dashboard; absent elsewhere. */
  startBotRule?(ruleId: string, event: { signature: TriggerEnvelopeSource; eventType: string | null; rawBody: Buffer }): Promise<TriggerDeliveryResult>;
  /** PAN-8197: the connected apps of the managed bots on the primary dashboard; absent elsewhere. */
  receiveAppEvent?(event: { id: string; rawBody: Buffer }): Promise<TriggerDeliveryResult>;
}

export interface TriggerDeliveryResult {
  status: number;
  body: Record<string, unknown>;
  retryAfterSeconds?: number;
}

const acceptedDeliveries = new Map<string, number[]>();

export function _resetTriggerRateLimitsForTests(): void {
  acceptedDeliveries.clear();
}

function header(headers: TriggerEventInput['headers'], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function secretMatches(record: TriggerRecord, urlSecret: string): boolean {
  const presented = Buffer.from(hashUrlSecret(urlSecret));
  const stored = Buffer.from(record.secretHash);
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

function parseJsonObject(rawBody: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function eventLabels(source: TriggerEnvelopeSource, input: Pick<TriggerEventInput, 'headers' | 'rawBody'>): { eventType: string | null; deliveryId: string | null } {
  if (source === 'stripe') {
    const body = parseJsonObject(input.rawBody);
    return {
      eventType: typeof body?.type === 'string' ? body.type : null,
      deliveryId: typeof body?.id === 'string' ? body.id : null,
    };
  }
  return {
    eventType: header(input.headers, 'x-github-event') ?? null,
    deliveryId: header(input.headers, 'x-github-delivery') ?? null,
  };
}

function doorError(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' ? error : null;
}

function held(reason: string): TriggerDeliveryResult {
  return { status: 503, body: { error: reason }, retryAfterSeconds: HOLD_RETRY_AFTER_SECONDS };
}

const TARGET_GONE: TriggerDeliveryResult = { status: 410, body: { error: 'target gone' } };
/** PAN-5701: a signed delivery already accepted within the replay window. A success, so senders and the inbox stop retrying. */
const DUPLICATE_DELIVERY: TriggerDeliveryResult = { status: 200, body: { duplicate: true } };
export const TRIGGER_NOT_FOUND: TriggerDeliveryResult = { status: 404, body: { error: 'not found' } };
const TRIGGER_ID_PATTERN = /^trg_[0-9a-f]{12}$/;

/** Log one outcome line. The id comes from the URL, so anything not shaped like a trigger id is logged as `-`. */
export function logTriggerOutcome(triggerId: string, result: TriggerDeliveryResult, log: (line: string) => void = console.log): void {
  const outcome =
    typeof result.body.error === 'string'
      ? result.body.error
      : typeof result.body.outcome === 'string'
        ? result.body.outcome
        : result.body.started
          ? 'started'
          : 'delivered';
  log(`[triggers] ${TRIGGER_ID_PATTERN.test(triggerId) ? triggerId : '-'} ${outcome} ${result.status}`);
}

/** Step 1: the record whose id and URL secret both match, else null. Unknown id and wrong secret look the same. */
export async function findTriggerByUrl(
  input: Pick<TriggerEventInput, 'triggerId' | 'urlSecret'>,
  deps: Pick<TriggerDeliveryDeps, 'readTriggers'>,
): Promise<TriggerRecord | null> {
  const record = (await deps.readTriggers()).find((candidate) => candidate.id === input.triggerId);
  return record && secretMatches(record, input.urlSecret) ? record : null;
}

export async function deliverTriggerEvent(input: TriggerEventInput, deps: TriggerDeliveryDeps): Promise<TriggerDeliveryResult> {
  // Step 1: URL secret. Unknown id and wrong secret must look the same.
  const record = await findTriggerByUrl(input, deps);
  const result = record ? await runAfterSecret(record, input, Math.floor(deps.now() / 1000), deps) : TRIGGER_NOT_FOUND;
  logTriggerOutcome(input.triggerId, result, deps.log);
  return result;
}

/** One event the overdeck.ai directory inbox held for this machine (PAN-2356 D-2356-17). */
export interface InboxDeliveryInput {
  headers: Record<string, string | string[] | undefined>; // lower-case names
  rawBody: Buffer;
  /** When the directory received the event, Unix milliseconds. */
  receivedAt: number;
}

/**
 * Steps 2-5 for an event from the directory inbox. Step 1 does not apply: the inbox secret in
 * the inbox URL already authorised the sender. A Stripe signature's 300 s tolerance is measured
 * against `receivedAt`, because the event may have waited up to 24 hours.
 */
export async function deliverInboxEvent(record: TriggerRecord, input: InboxDeliveryInput, deps: TriggerDeliveryDeps): Promise<TriggerDeliveryResult> {
  const result = await runAfterSecret(record, input, Math.floor(input.receivedAt / 1000), deps);
  logTriggerOutcome(record.id, result, deps.log);
  return result;
}

async function runAfterSecret(
  record: TriggerRecord,
  input: Pick<TriggerEventInput, 'headers' | 'rawBody'>,
  stripeNowSeconds: number,
  deps: TriggerDeliveryDeps,
): Promise<TriggerDeliveryResult> {
  // Step 2: signature over the exact raw bytes.
  let source: TriggerEnvelopeSource = 'unsigned';
  if (record.verify !== 'none') {
    if (!record.signingSecret) return { status: 503, body: { error: 'signing secret not set' } };
    const check =
      record.verify === 'github'
        ? verifyGitHubSignature(input.rawBody, header(input.headers, 'x-hub-signature-256'), record.signingSecret)
        : record.verify === 'stripe'
          ? verifyStripeSignature(input.rawBody, header(input.headers, 'stripe-signature'), record.signingSecret, stripeNowSeconds)
          : verifyComposioSignature(input.rawBody, { id: header(input.headers, 'webhook-id'), timestamp: header(input.headers, 'webhook-timestamp'), signature: header(input.headers, 'webhook-signature') }, record.signingSecret, stripeNowSeconds);
    if (!check.ok) return { status: 401, body: { error: 'invalid signature' } };
    source = record.verify;
  }

  // PAN-5701: a signed body accepted within the replay window is answered as a success and does
  // nothing (GitHub signatures carry no timestamp, so a captured delivery would verify again).
  // The key is confirmed only after the delivery succeeded and released when it was refused or
  // threw, so a genuine retry still runs.
  if (source === 'unsigned') return deliverVerified(record, input, source, deps);
  const replayKey = signedDeliveryKey(`trigger:${record.id}`, input.rawBody);
  const claim = await deps.replayGuard.claim(replayKey, deps.now());
  if (claim === 'duplicate') return DUPLICATE_DELIVERY;
  // Another copy is still being handled: the sender retries, and gets `duplicate` once it succeeded.
  if (claim === 'in-flight') return held('the same delivery is still being handled');
  let result: TriggerDeliveryResult;
  try {
    result = await deliverVerified(record, input, source, deps);
  } catch (error) {
    deps.replayGuard.release(replayKey);
    throw error;
  }
  // A failed write keeps the key in memory for this process; the delivery already happened.
  if (result.status >= 200 && result.status < 300) await deps.replayGuard.confirm(replayKey, deps.now(), record.id).catch(() => undefined);
  else deps.replayGuard.release(replayKey);
  return result;
}

/** Steps 3-5, after the signature (if any) verified. */
async function deliverVerified(
  record: TriggerRecord,
  input: Pick<TriggerEventInput, 'headers' | 'rawBody'>,
  source: TriggerEnvelopeSource,
  deps: TriggerDeliveryDeps,
): Promise<TriggerDeliveryResult> {
  // Step 3: rolling one-hour rate limit. Check and reserve with no await in
  // between, so concurrent events for one trigger cannot all pass the check.
  const now = deps.now();
  const recent = (acceptedDeliveries.get(record.id) ?? []).filter((at) => now - at < TRIGGER_RATE_WINDOW_MS);
  acceptedDeliveries.set(record.id, recent);
  const limit =
    record.target.kind === 'project'
      ? TRIGGER_PROJECT_STARTS_PER_HOUR
      : record.target.kind === 'jira'
        ? TRIGGER_JIRA_EVENTS_PER_HOUR
        : record.target.kind === 'bot-apps'
        ? TRIGGER_APP_EVENTS_PER_HOUR
        : TRIGGER_CONVERSATION_MESSAGES_PER_HOUR;
  if (recent.length >= limit) return { status: 429, body: { error: 'rate limit' }, retryAfterSeconds: RATE_LIMIT_RETRY_AFTER_SECONDS };
  recent.push(now);

  // PAN-6508: a Jira delivery holds ids only; Jira delegation reads the facts back from Jira.
  if (record.target.kind === 'jira') {
    return deps.delegateJira ? deps.delegateJira(record.target, input.rawBody) : held('Jira delegation is not running');
  }

  // PAN-8192: the rule holds the task, so it gets the event and no message.
  if (record.target.kind === 'bot-rule') {
    if (!deps.startBotRule) return held('bot rules are not running');
    return deps.startBotRule(record.target.ruleId, { signature: source, eventType: eventLabels(source, input).eventType, rawBody: input.rawBody });
  }

  // PAN-8197: the event names its connection, and only the rules of that one bot hear of it.
  if (record.target.kind === 'bot-apps') {
    if (!deps.receiveAppEvent) return held('bot apps are not running');
    return deps.receiveAppEvent({ id: header(input.headers, 'webhook-id') ?? '', rawBody: input.rawBody });
  }

  // Step 4: envelope.
  const message = buildTriggerEnvelope({
    trigger: { id: record.id, name: record.name, template: record.template },
    source,
    ...eventLabels(source, input),
    rawBody: input.rawBody,
  });

  // Step 5: deliver. Reaching here keeps the reserved rate-limit slot.
  const target = record.target;
  if (target.kind === 'conversation') {
    const pending = await deps.pendingInputKinds(target.conversation);
    if (pending === null) return TARGET_GONE;
    if (pending.length > 0) return held('conversation is waiting for an operator answer');
    const sent = await deps.sendMessage(target.conversation, message);
    if (sent.status >= 200 && sent.status < 300) return { status: 202, body: { delivered: true, conversation: target.conversation } };
    if (sent.status === 404 || sent.status === 422) return TARGET_GONE;
    return held(doorError(sent.body) ?? 'message delivery failed');
  }

  const createBody: Record<string, unknown> = { message, projectKey: target.projectKey };
  if (target.model) createBody.model = target.model;
  if (target.harness) createBody.harness = target.harness;
  if (target.effort) createBody.effort = target.effort;
  const started = await deps.startConversation(createBody);
  if (started.status === 201) {
    const row = started.body as { name?: unknown; id?: unknown };
    return { status: 202, body: { started: true, conversation: row.name, id: row.id } };
  }
  const error = doorError(started.body);
  if (started.status === 400 && error && /project/i.test(error)) return TARGET_GONE;
  return held(error ?? 'conversation start failed');
}
