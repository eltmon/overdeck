/**
 * The two reactions on a person's own message in a chat or on GitHub (PAN-8485): 👀 (`seen`) when Overdeck has it, 👍
 * (`started`) when the work on it begins. Callers say what happened, and a port for each service makes the call. A
 * service without a port shows nothing. See "👀 and 👍 on a message" in docs/CONNECT-SERVICE.md.
 *
 * 1. Each step is written before its call and never tried again, because a second call could bring back a reaction that
 *    a person took away. 👀 never comes after 👍.
 * 2. A message that was delivered can still wait in a queue. So the caller stores a sign, and `tick` sets 👍 when it sees
 *    the sign: the model got the message, the agent runs, or the turn of the bot runs. This also works after a restart.
 * 3. No caller waits for a reaction or hears of its failure. A failure is one line in the log, without the service's words.
 *
 * The file has ids only, no text and no name of a person. A write drops what is older than 10 days.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ManagedBotChatMessageStatus } from '@overdeck/contracts';

import { getManagedBotChatMessage } from '../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBotRouteTurn } from '../../../lib/overdeck/managed-bot-route-records.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { readTieMessages, type TieMessage } from './chat-tie-answer.js';
import { runningAgentOf } from './delegation-agents.js';

const REACTIONS_FILENAME = join('integrations', 'chat-reactions.json');
export const REACTIONS_KEEP_MS = 10 * 24 * 3_600_000;
export const REACTIONS_TICK_MS = 10_000;
/** A sign is looked for at every tick this long, and then once in `SLOW_LOOK_MS`. */
const EAGER_MS = 10 * 60_000;
const SLOW_LOOK_MS = 60_000;
/** An agent that somebody else starts hours later does not work on this message. */
const AGENT_SIGN_MS = 30 * 60_000;
const SIGN_MS = 24 * 3_600_000;
const READ_ROWS = 200;

export type ReactionStep = 'seen' | 'started';
/** For the services that take the emoji itself. */
export const REACTION_EMOJI = { seen: '👀', started: '👍' } as const;

/** `place`: only where the event id does not name it (Discord: channel, GitHub: owner/repo). */
export interface ReactionTarget {
  readonly provider: string;
  readonly installationId: string;
  readonly eventId: string;
  readonly place?: string;
}

/** What shows that the work on a message has begun. `marker`: a part of the sent text that no other message has. */
export type StartSign =
  | { readonly kind: 'message'; readonly to: 'agent' | 'conversation'; readonly name: string; readonly marker: string }
  | { readonly kind: 'agent'; readonly issueId: string }
  | { readonly kind: 'turn'; readonly turnId: string };

/** How one service reacts; its relay file defines it. */
export interface ReactionPort {
  react(target: ReactionTarget, step: ReactionStep): Promise<void>;
}

/** The connection was made before Overdeck asked for the right to react. */
export class ReactionRightMissing extends Error {}

/** Where the signs are looked for. The first two throw when they cannot tell. */
export interface ReactionLooks {
  runningAgentOf(issueId: string): Promise<string | null>;
  messagesOf(to: 'agent' | 'conversation', name: string): Promise<readonly TieMessage[]>;
  /** Null: there is no such turn, or its message is gone. `none`: it has no message yet. */
  turnStatus(turnId: string): ManagedBotChatMessageStatus | 'none' | null;
}

interface MessageRecord {
  readonly target: ReactionTarget;
  readonly step: ReactionStep | null;
  readonly sign: StartSign | null;
  readonly signAt: number;
  readonly at: number;
}
interface ReactionsState {
  readonly messages: Readonly<Record<string, MessageRecord>>;
  /** `provider|installationId` → when the service first said that the right is missing. */
  readonly rights: Readonly<Record<string, number>>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const areStrings = (...values: readonly unknown[]): boolean => values.every((value) => typeof value === 'string');

function isSign(value: unknown): value is StartSign {
  if (!isObject(value)) return false;
  if (value['kind'] === 'message') return (value['to'] === 'agent' || value['to'] === 'conversation') && areStrings(value['name'], value['marker']);
  return (value['kind'] === 'agent' && areStrings(value['issueId'])) || (value['kind'] === 'turn' && areStrings(value['turnId']));
}

function isMessageRecord(value: unknown): value is MessageRecord {
  if (!isObject(value) || !isObject(value['target'])) return false;
  const { target, step, sign, signAt, at } = value;
  return areStrings(target['provider'], target['installationId'], target['eventId']) && (target['place'] === undefined || areStrings(target['place']))
    && (step === null || step === 'seen' || step === 'started') && (sign === null || isSign(sign)) && typeof signAt === 'number' && typeof at === 'number';
}

/** The parsed file without wrong entries, or null when it is not a version-1 file. */
function stateOf(value: unknown): ReactionsState | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['messages']) || !isObject(value['rights'])) return null;
  return {
    messages: Object.fromEntries(Object.entries(value['messages']).filter((entry): entry is [string, MessageRecord] => isMessageRecord(entry[1]))),
    rights: Object.fromEntries(Object.entries(value['rights']).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
  };
}

const keyOf = ({ provider, installationId, place, eventId }: ReactionTarget): string => `${provider}|${installationId}|${place ?? ''}|${eventId}`;
const rightKey = (provider: string, installationId: string): string => `${provider}|${installationId}`;
/** A click on a button is no message. */
const isClick = ({ eventId }: ReactionTarget): boolean => eventId.startsWith('act:');

/** The nonce of the first envelope in a text that Overdeck sends; the transcript shows it when the model gets the text. */
export function markerOf(text: string): string | null {
  return /<<<OVERDECK_TRACKER_TEXT nonce=([0-9a-f]{16}) /.exec(text)?.[1] ?? null;
}

async function messagesOf(to: 'agent' | 'conversation', name: string): Promise<readonly TieMessage[]> {
  if (to === 'conversation') return readTieMessages(name, { mode: 'latest', limit: READ_ROWS });
  // Loaded when used: it brings in the agents route.
  const { buildAgentConversationResult } = await import('../routes/agents/conversation.js');
  const result = await buildAgentConversationResult(name);
  if (result.status !== 200) throw new Error('agent messages unavailable');
  return (result.body as { readonly messages: readonly TieMessage[] }).messages;
}

function turnStatus(turnId: string): ManagedBotChatMessageStatus | 'none' | null {
  const turn = getManagedBotRouteTurn(turnId);
  if (turn === null) return null;
  return turn.messageId === null ? 'none' : getManagedBotChatMessage(turn.messageId)?.status ?? null;
}

export class ChatReactions {
  private readonly path: () => string;
  private readonly looks: ReactionLooks;
  private readonly ports = new Map<string, ReactionPort>();
  private state: ReactionsState | null = null;
  /** The one queue of the file. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The last call of each message that is not over. */
  private readonly turns = new Map<string, Promise<void>>();
  private looked: ReadonlyMap<string, number> = new Map();
  private ticking: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor({ path, looks }: { readonly path?: () => string; readonly looks?: ReactionLooks } = {}) {
    this.path = path ?? (() => join(getOverdeckHome(), REACTIONS_FILENAME));
    this.looks = looks ?? { runningAgentOf, messagesOf, turnStatus };
  }

  /** Answers with the way to take the port out. */
  register(provider: string, port: ReactionPort): () => void {
    this.ports.set(provider, port);
    return () => {
      if (this.ports.get(provider) === port) this.ports.delete(provider);
    };
  }

  /** Overdeck has the message, also when it waits for an approval. */
  seen(target: ReactionTarget): void {
    this.inTurn(target, 'seen', (port) => this.step(target, 'seen', port));
  }

  /** The work on the message begins when the sign is there. The first sign of a message counts. */
  startsWhen(target: ReactionTarget, sign: StartSign): void {
    this.inTurn(target, 'started', async () => {
      const known = await this.read(target);
      if (known?.sign || known?.step === 'started') return;
      await this.write(target, { step: known?.step ?? null, sign, signAt: Date.now() });
    });
  }

  /** The work did not start: forgets the sign. */
  startFailed(target: ReactionTarget): void {
    this.inTurn(target, 'started', () => this.forget(target));
  }

  /** When the service first said that this connection has no right to react; null when it has it, or nobody knows. */
  async rightMissingSince(provider: string, installationId: string): Promise<number | null> {
    return this.enqueue(async () => (await this.load()).rights[rightKey(provider, installationId)] ?? null).catch(() => null);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), REACTIONS_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Looks for the open signs; a call during a tick waits for that one. */
  tick(): Promise<void> {
    this.ticking ??= this.look().catch(() => undefined).finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Every call so far is over. */
  async idle(): Promise<void> {
    while (this.turns.size > 0) await Promise.all(this.turns.values());
    await this.queue;
  }

  // ---- the steps ----

  /** Runs after the earlier calls for the same message. Does nothing without a port, and never throws. */
  private inTurn(target: ReactionTarget, step: ReactionStep, run: (port: ReactionPort) => Promise<void>): void {
    const port = this.ports.get(target.provider);
    if (port === undefined || isClick(target)) return;
    const key = keyOf(target);
    const settled = (this.turns.get(key) ?? Promise.resolve())
      .then(() => run(port))
      .catch(() => console.warn(`[chat-reactions] ${target.provider} ${target.eventId} ${step} failed`))
      .then(() => {
        if (this.turns.get(key) === settled) this.turns.delete(key);
      });
    this.turns.set(key, settled);
  }

  private async step(target: ReactionTarget, step: ReactionStep, port: ReactionPort): Promise<void> {
    const known = await this.read(target);
    if (step === 'seen' ? known?.step : !known?.sign) return;
    await this.write(target, { step, sign: step === 'seen' ? known?.sign ?? null : null, signAt: known?.signAt ?? 0 });
    const right = rightKey(target.provider, target.installationId);
    try {
      await port.react(target, step);
    } catch (error) {
      if (!(error instanceof ReactionRightMissing)) throw error;
      // Settings says it, so the log has no line for each message.
      return this.change((state) => (state.rights[right] === undefined ? { ...state, rights: { ...state.rights, [right]: Date.now() } } : state));
    }
    await this.change((state) => (state.rights[right] === undefined ? state : { ...state, rights: Object.fromEntries(Object.entries(state.rights).filter(([key]) => key !== right)) }));
  }

  private async look(): Promise<void> {
    const { messages } = await this.enqueue(() => this.load());
    const now = Date.now();
    const looked = new Map<string, number>();
    const reads = new Map<string, Promise<readonly TieMessage[]>>();
    for (const [key, { target, sign, signAt }] of Object.entries(messages)) {
      // A call for the message that is not over may be this very 👍, at a slow service.
      if (sign === null || this.turns.has(key) || !this.ports.has(target.provider)) continue;
      const age = now - signAt;
      const before = this.looked.get(key) ?? 0;
      const due = age < EAGER_MS || now - before >= SLOW_LOOK_MS;
      looked.set(key, due ? now : before);
      if (!due) continue;
      const found = age >= (sign.kind === 'agent' ? AGENT_SIGN_MS : SIGN_MS) ? 'over' : await this.find(sign, reads).catch(() => 'not yet' as const);
      // Not awaited: a service that never answers must not stop the other signs.
      if (found === 'over') this.startFailed(target);
      if (found === 'started') this.inTurn(target, 'started', (port) => this.step(target, 'started', port));
    }
    this.looked = looked;
  }

  private async find(sign: StartSign, reads: Map<string, Promise<readonly TieMessage[]>>): Promise<'started' | 'not yet' | 'over'> {
    if (sign.kind === 'agent') return (await this.looks.runningAgentOf(sign.issueId)) === null ? 'not yet' : 'started';
    if (sign.kind === 'turn') {
      const status = this.looks.turnStatus(sign.turnId);
      if (status === 'running' || status === 'answered') return 'started';
      return status === 'none' || status === 'waiting' || status === 'sending' ? 'not yet' : 'over';
    }
    const key = `${sign.to}|${sign.name}`;
    const read = reads.get(key) ?? this.looks.messagesOf(sign.to, sign.name);
    reads.set(key, read);
    return (await read).some(({ role, text }) => role === 'user' && text.includes(sign.marker)) ? 'started' : 'not yet';
  }

  // ---- the file ----

  private read(target: ReactionTarget): Promise<MessageRecord | undefined> {
    return this.enqueue(async () => (await this.load()).messages[keyOf(target)]);
  }

  private write(target: ReactionTarget, next: Pick<MessageRecord, 'step' | 'sign' | 'signAt'>): Promise<void> {
    const key = keyOf(target);
    return this.change((state) => ({ ...state, messages: { ...state.messages, [key]: { target, ...next, at: state.messages[key]?.at ?? Date.now() } } }));
  }

  /** Takes the sign out. */
  private async forget(target: ReactionTarget): Promise<void> {
    const known = await this.read(target);
    if (known?.sign) await this.write(target, { step: known.step, sign: null, signAt: known.signAt });
  }

  /** Writes only when `update` answers something else. */
  private change(update: (state: ReactionsState) => ReactionsState): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.load();
      const next = update(state);
      if (next === state) return;
      const oldest = Date.now() - REACTIONS_KEEP_MS;
      // Kept in memory first: when the file cannot be written, this process still tries nothing a second time.
      this.state = {
        messages: Object.fromEntries(Object.entries(next.messages).filter(([, { at }]) => at >= oldest)),
        rights: Object.fromEntries(Object.entries(next.rights).filter(([, since]) => since >= oldest)),
      };
      await this.save(this.state);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ReactionsState> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return (this.state = { messages: {}, rights: {} });
    }
    let parsed: ReactionsState | null = null;
    try {
      parsed = stateOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[chat-reactions] the reactions were unreadable; moved them to ${aside} and started empty`);
      parsed = { messages: {}, rights: {} };
    }
    return (this.state = parsed);
  }

  private async save(state: ReactionsState): Promise<void> {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ v: 1, ...state })}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}

/** The one of this process. */
export const chatReactions = new ChatReactions();
