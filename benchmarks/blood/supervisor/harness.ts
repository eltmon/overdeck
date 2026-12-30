/**
 * PAN-8105: runs one schedule through the real `deliverAgentMessage` and the
 * real `createPtySupervisorServer`, with nothing outside this process.
 *
 * The doubles sit below the code under test: an in-memory connection under both
 * ends of `node:http`, a fake PTY, the first exercise's fake tmux, and
 * `fs/promises` in memory. Each hold point stops the real code until the
 * schedule releases it. The driver lets real I/O turns finish first and then
 * passes fake time in small steps, only until everybody waits again (PRD D-3).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as http from 'node:http';
import { duplexPair, type Duplex } from 'node:stream';

import { activeComposerPayloadPresence, type ComposerPayloadPresence } from '../../../src/lib/pane-composer.js';
import { supervisorInjectionBudgetMs, SUPERVISOR_CLIENT_MARGIN_MS } from '../../../src/lib/channels/injection-budget.js';
import { FakeTmux, KEY, PAYLOAD, SESSION, type Actor } from '../delivery/fake-tmux.js';
import { brokenRules } from './trace.mjs';

export const AGENT = 'agent-synthetic';
const TOKEN = 'synthetic-token';
/** Starts the one output line that carries the exported rows. */
export const ROWS_MARK = 'BLOOD_SUPERVISOR_ROWS ';
/** The only address the supervisor may post to, and only to the stub of `fetch`. */
const LIFECYCLE_URL = `http://127.0.0.1:3011/api/agents/${AGENT}/lifecycle`;
/** Real I/O turns without a change after which nobody is on the way any more. */
const QUIET_TURNS = 20;
const STEP_MS = 50;
const DEADLINE_MS = supervisorInjectionBudgetMs(PAYLOAD.length) + SUPERVISOR_CLIENT_MARGIN_MS;

// Captured before a test installs fake timers.
const realImmediate = globalThis.setImmediate;
const realNow = performance.now.bind(performance);

export interface TraceAction { seq: number; actor: Actor | 'S' | 'env'; op: string; outcome?: string }
export type RowEvent = { seq: number; type: string; attempt: string } & Record<string, unknown>;
export interface Post { composer: string[]; accepted: Record<string, string[]>; socket: boolean; menu: boolean; incarnation: number }
export interface Trace {
  id: string; label?: string; origin: string; note: string; actions: TraceAction[];
  call: { method: 'auto' | 'supervisor'; dedupKey: string; messageId: string | null };
  expect: { events: RowEvent[]; post: Post; probe: string; rules: string[] };
}
/** Planted defects for the controls (PRD WI-4). The product code stays as it is. */
export type Defect = 'none' | 'reservation-bypassed' | 'lost-reply-as-refused' | 'reservation-kept';
export interface ReplayRow {
  id: string; defect: Defect; steps: number; events: RowEvent[]; post: Post; probe: string | null; rules: string[];
  divergence: { seq: number; wanted: string; offered: string[] } | null;
}

export interface Subject {
  deliverAgentMessage(agentId: string, message: string, caller: string, method: 'auto' | 'supervisor', opts: { dedupKey: string; messageId?: string }): Promise<{ ok: boolean; path: string; deduplicated?: boolean; failure?: string }>;
  createPtySupervisorServer(agentId: string, child: never, deps: { readPayloadPresence(content: string): Promise<ComposerPayloadPresence> }): http.Server;
  resetPromptGuard(): void;
  /** Make the synthetic socket path exist or not. */
  setSocketPath(present: boolean): void;
}

/** The real code does not offer the step the schedule wants. */
export class ReplayDivergence extends Error {
  constructor(readonly seq: number, readonly wanted: string, readonly offered: string[]) {
    super(`Step ${seq} wants ${wanted}, but the real code offers ${offered.join(', ') || 'nothing'}`);
    this.name = 'ReplayDivergence';
  }
}

type Release = (outcome: string) => void;
type Stage = 'running' | 'token' | 'connect' | 'undelivered' | 'sent' | 'reply' | 'fallback' | 'done' | 'abandoned';
interface Attempt {
  name: string; actor: Actor; stage: Stage; release: Release | null;
  postedAt: number; socket: Duplex | null; timeoutAsked: boolean; reservation: string;
}
interface SupervisorRequest { attempt: Attempt; answered: boolean; supervisor: Supervisor }
interface Injection {
  owner: string; echo: 'held' | 'live' | 'mute'; typed: boolean; before: { lines: string[]; cursorY: number } | null;
}
interface Supervisor {
  incarnation: number; dead: boolean; server: http.Server; listeners: Set<(data: string) => void>;
  injection: Injection | null; presence: Release | null;
}

const context = new AsyncLocalStorage<{ world: World; attempt?: Attempt; request?: SupervisorRequest }>();
const attemptOf = new WeakMap<Duplex, Attempt>();

const codeError = (message: string, code: string) => Object.assign(new Error(message), { code });
const never = <T>() => new Promise<T>(() => {});
const OPEN: Stage[] = ['connect', 'undelivered', 'sent', 'reply'];

function toldBy(error: unknown): string {
  const { name = '', message = '' } = (error ?? {}) as Error;
  if (name === 'AmbiguousKeyedDeliveryError') return 'ambiguous';
  if (name === 'KeyedSubmitBlockedMenuError') return 'menu-blocked';
  if (name === 'KeyedMarkerVerificationError' || name === 'KeyedSubmitTargetDeadError') return 'tmux-failed';
  if (message.includes('PTY supervisor delivery failed')) return 'supervisor-failed';
  throw error;
}

export class World {
  readonly tmux = new FakeTmux();
  readonly events: RowEvent[] = [];
  readonly files = new Map<string, string>();
  turnStartedPosts = 0;
  private readonly attempts: Attempt[] = [];
  private readonly requests: SupervisorRequest[] = [];
  private composer: string[] = [];
  private readonly accepted: Record<string, string[]> = {};
  private socket = true;
  private supervisor: Supervisor;
  private seq = 0;
  private fatal: unknown = null;
  private recording = true;
  /** After the trace every hold point lets the code pass. */
  private open = false;

  constructor(
    private readonly subject: Subject,
    private readonly actual: typeof http,
    private readonly call: Trace['call'],
    private readonly advance: (ms: number) => Promise<unknown>,
    private readonly defect: Defect,
  ) {
    subject.setSocketPath(true);
    this.supervisor = this.startSupervisor();
  }

  // --- Seams: what the mocked modules call. ---

  /** Any part of the doubles that meets something unknown fails the whole replay, even if the real code hides the error. */
  refuse(message: string): Error {
    const error = new Error(message);
    this.fatal ??= error;
    return error;
  }

  readFile = async (path: string): Promise<string> => {
    if (path.endsWith(`/agents/${AGENT}/pty-token`)) {
      const attempt = this.caller();
      if (attempt && await this.hold(attempt, 'token') === 'fail') throw codeError('synthetic read failure', 'EIO');
      return `${TOKEN}\n`;
    }
    const text = this.files.get(path);
    if (text === undefined) throw codeError(`no such file: ${path}`, 'ENOENT');
    return text;
  };

  /** The client end. Everything above the connection is the real `http.request`. */
  request = (options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest => {
    const attempt = this.caller();
    if (!attempt) throw this.refuse('A request came from outside a caller.');
    attempt.postedAt = Date.now();
    const request = this.actual.request({
      ...options,
      agent: undefined,
      socketPath: undefined,
      createConnection: (_options: unknown, connected: (error: Error | null, socket?: Duplex) => void) => {
        void this.hold(attempt, 'connect').then((outcome) => {
          if (outcome === 'refused') return connected(codeError('connect ECONNREFUSED synthetic', 'ECONNREFUSED'));
          if (outcome === 'ok' && !this.socket) return connected(codeError('connect ENOENT synthetic', 'ENOENT'));
          const [client, server] = duplexPair();
          attempt.socket = client;
          attempt.stage = outcome === 'ok' ? 'sent' : 'undelivered';
          connected(null, client);
          if (outcome === 'ok') this.arrive(attempt, server);
        });
        return undefined as never;
      },
    }, onResponse);
    request.on('error', (error: Error) => {
      if (error.message === 'socket POST timeout' && !attempt.timeoutAsked && attempt.stage !== 'abandoned' && !this.open) {
        this.fatal ??= new ReplayDivergence(this.seq, 'no deadline', [`${attempt.name} timeout`]);
      }
    });
    if (this.defect === 'reservation-bypassed') {
      const write = request.write.bind(request) as (chunk: string) => boolean;
      request.write = ((chunk: string) => write(chunk.replaceAll(KEY, attempt.reservation))) as typeof request.write;
    }
    return request;
  };

  /** The server end: the real server, with the attempt attached to each request. */
  createServer = (handler: http.RequestListener): http.Server => this.actual.createServer((req, res) => {
    const attempt = attemptOf.get(req.socket as unknown as Duplex);
    if (!attempt) throw this.refuse('A request has no attempt.');
    const request: SupervisorRequest = { attempt, answered: false, supervisor: this.supervisor };
    this.requests.push(request);
    const end = res.end.bind(res) as (body: string) => http.ServerResponse;
    res.end = ((body: string) => { this.answer(request, res.statusCode, body, () => end(body)); return res; }) as typeof res.end;
    context.run({ world: this, request }, () => { void handler(req, res); });
  });

  tmuxExec = async (args: readonly string[]): Promise<{ stdout: string }> => {
    const attempt = this.caller();
    if (!attempt) throw this.refuse(`A tmux command came from outside a caller: ${args.join(' ')}`);
    if (attempt.stage === 'abandoned') return never();
    const seen = this.tmux.events.length;
    let stdout: string;
    try {
      stdout = this.tmux.execute(args.map((word) => word.replaceAll(AGENT, SESSION)), attempt.actor, '', this.files);
    } catch (error) {
      this.fatal ??= error;
      throw error;
    }
    for (const event of this.tmux.events.slice(seen)) {
      if (event.type === 'paste' && event.landed) this.composer.push(attempt.name);
      if (event.type === 'enter') this.submitted('fallback-submit', attempt.name, event.menu);
    }
    return { stdout };
  };

  capturePane = async (): Promise<string> => this.tmux.screen().lines.join('\n');

  /** The first question of the tmux tier, so its entry. */
  sessionExists = async (): Promise<boolean> => {
    const attempt = this.caller();
    if (!attempt) throw this.refuse('The tmux tier was entered from outside a caller.');
    if (attempt.stage !== 'abandoned') this.record('fallback-attempt', attempt.name, {});
    await this.hold(attempt, 'fallback');
    return true;
  };

  fetch = async (url: unknown): Promise<{ ok: boolean }> => {
    if (String(url) !== LIFECYCLE_URL) throw this.refuse(`An unexpected fetch: ${String(url)}`);
    this.turnStartedPosts += 1;
    return { ok: true };
  };

  // --- Hold points. ---

  private caller(): Attempt | undefined {
    return context.getStore()?.attempt;
  }

  private hold(attempt: Attempt, stage: 'token' | 'connect' | 'fallback' | 'reply'): Promise<string> {
    if (attempt.stage === 'abandoned') return never();
    if (this.open) return Promise.resolve('ok');
    attempt.stage = stage;
    return new Promise((resolve) => { attempt.release = resolve; });
  }

  private release(attempt: Attempt, outcome: string): void {
    const release = attempt.release;
    attempt.release = null;
    attempt.stage = 'running';
    release?.(outcome);
  }

  // --- The supervisor: a fake PTY under the real server. ---

  private startSupervisor(): Supervisor {
    const supervisor: Supervisor = { incarnation: this.tmux.pane.incarnation, dead: false, listeners: new Set(), injection: null, presence: null, server: null as never };
    const child = {
      write: (data: string) => this.typed(supervisor, data),
      onData: (listener: (data: string) => void) => {
        supervisor.listeners.add(listener);
        return { dispose: () => supervisor.listeners.delete(listener) };
      },
    };
    supervisor.server = context.run({ world: this }, () => this.subject.createPtySupervisorServer(AGENT, child as never, {
      readPayloadPresence: (content) => this.readPresence(supervisor, content),
    }));
    return supervisor;
  }

  private arrive(attempt: Attempt, server: Duplex): void {
    attemptOf.set(server, attempt);
    this.supervisor.server.emit('connection', server);
  }

  private typed(supervisor: Supervisor, data: string): void {
    if (supervisor.dead) return;
    const owner = context.getStore()?.request?.attempt.name;
    if (!owner) throw this.refuse('A PTY write came from outside a request.');
    if (data === PAYLOAD) {
      if (supervisor.injection?.owner !== owner) {
        if (supervisor.injection && this.defect !== 'reservation-bypassed') throw this.refuse(`${owner} types while ${supervisor.injection.owner} injects.`);
        supervisor.injection = { owner, echo: this.open ? 'live' : 'held', typed: false, before: null };
      }
      supervisor.injection.typed = !this.tmux.pane.menu; // a menu swallows the text
      if (supervisor.injection.typed) {
        this.tmux.pane.payload += 1;
        this.composer.push(owner);
      }
      if (supervisor.injection.echo === 'live') this.echo(supervisor);
    } else if (data === '\r') {
      const injection = supervisor.injection!;
      injection.before ??= this.tmux.screen();
      const { menu } = this.tmux.pane;
      this.submitted('supervisor-submit', owner, menu);
      if (menu) this.tmux.pane.menu = false;
      else this.tmux.pane.payload = 0;
    } else if (/^\x7f+$/.test(data)) {
      if (supervisor.injection?.echo === 'held') this.fatal ??= new ReplayDivergence(this.seq, 'no echo window to end', ['S echo missing']);
      if (this.composer.pop() !== undefined) this.tmux.pane.payload -= 1;
    } else throw this.refuse(`The fake PTY does not know this input: ${JSON.stringify(data)}`);
  }

  private echo(supervisor: Supervisor): void {
    if (supervisor.injection?.typed) for (const listener of supervisor.listeners) listener(PAYLOAD);
  }

  private async readPresence(supervisor: Supervisor, content: string): Promise<ComposerPayloadPresence> {
    const injection = supervisor.injection;
    const outcome = this.open && this.defect !== 'reservation-kept' ? 'ok' : await new Promise<string>((resolve) => { supervisor.presence = resolve; });
    if (outcome === 'fail') throw new Error('synthetic unreadable screen');
    const { lines, cursorY } = outcome === 'stale' && injection?.before ? injection.before : this.tmux.screen();
    return activeComposerPayloadPresence({ text: lines.join('\n'), cursorY }, content);
  }

  /** An Enter reached the pane. A menu takes it; otherwise the pane accepts every copy in the composer. */
  private submitted(type: 'supervisor-submit' | 'fallback-submit', attempt: string, menu: boolean): void {
    const copies = menu ? [] : this.composer.splice(0);
    const { incarnation } = this.tmux.pane;
    if (copies.length > 0) (this.accepted[incarnation] ??= []).push(...copies);
    this.record(type, attempt, { incarnation, copies, menu });
  }

  private answer(request: SupervisorRequest, status: number, body: string, send: () => void): void {
    const { attempt, supervisor } = request;
    request.answered = true;
    if (supervisor.injection?.owner === attempt.name) supervisor.injection = null;
    if (supervisor.dead) return;
    const reply = status === 200 ? (body.includes('"deduplicated":true') ? 'deduplicated' : 'injected') : 'failed';
    if (status !== 200 && status !== 502) this.refuse(`The supervisor answered ${status}: ${body}`);
    this.record('reply', attempt.name, { reply });
    if (attempt.stage !== 'sent') return; // nobody waits for it any more
    void this.hold(attempt, 'reply').then((outcome) => {
      if (outcome === 'ok') return send();
      attempt.socket!.destroy(this.defect === 'lost-reply-as-refused' ? codeError('connect ECONNREFUSED synthetic', 'ECONNREFUSED') : codeError('read ECONNRESET', 'ECONNRESET'));
    });
  }

  // --- The schedule. ---

  private record(type: string, attempt: string, fields: Record<string, unknown>): void {
    if (this.recording) this.events.push({ seq: this.seq, type, attempt, ...fields } as RowEvent);
  }

  private start(actor: Actor): void {
    const number = this.attempts.filter((attempt) => attempt.actor === actor).length + 1;
    const name = `${actor}${number}`;
    const attempt: Attempt = {
      name, actor, stage: 'running', release: null, postedAt: 0, socket: null, timeoutAsked: false,
      reservation: `${KEY.slice(0, -name.length)}${name}`,
    };
    this.attempts.push(attempt);
    const { method, dedupKey, messageId } = this.call;
    void context.run({ world: this, attempt }, async () => {
      let told: string;
      let path: string | null = null;
      try {
        const result = await this.subject.deliverAgentMessage(AGENT, PAYLOAD, 'synthetic-caller', method, { dedupKey, ...(messageId !== null && { messageId }) });
        if (!result.ok) throw new Error(`Delivery refused: ${result.failure}`);
        told = result.failure?.startsWith('dropped: ') ? 'dropped' : result.deduplicated ? 'deduplicated' : 'delivered';
        path = result.path;
      } catch (error) {
        try {
          told = toldBy(error);
        } catch (unknown) {
          this.fatal ??= unknown;
          return;
        }
      }
      if (attempt.stage === 'abandoned') return;
      attempt.stage = 'done';
      this.record('result', name, { told, path });
    });
  }

  private latest(actor: Actor): Attempt | undefined {
    return this.attempts.findLast((attempt) => attempt.actor === actor);
  }

  private live(attempt: Attempt | undefined): boolean {
    return attempt !== undefined && attempt.stage !== 'done' && attempt.stage !== 'abandoned';
  }

  private mayTimeOut(attempt: Attempt): boolean {
    const open = this.attempts.filter((other) => OPEN.includes(other.stage));
    return attempt.stage !== 'connect' && open.includes(attempt) && open.every((other) => attempt.postedAt <= other.postedAt)
      && this.supervisor.injection?.echo !== 'held';
  }

  /** What the schedule may ask next. */
  private offered(): string[] {
    const offers: string[] = [];
    for (const actor of ['A', 'B'] as const) {
      const attempt = this.latest(actor);
      if (!attempt || !this.live(attempt)) offers.push(`${actor} start`);
      else {
        if (attempt.release) offers.push(`${actor} ${attempt.stage}`);
        if (this.mayTimeOut(attempt)) offers.push(`${actor} timeout`);
      }
    }
    if (this.supervisor.presence) offers.push('S presence');
    else if (this.supervisor.injection?.echo === 'held') offers.push('S echo');
    return offers;
  }

  private env(op: string): void {
    if (op === 'socket-missing' || op === 'socket-back') {
      this.socket = op === 'socket-back';
      this.subject.setSocketPath(this.socket);
    } else if (op === 'dashboard-restart') {
      for (const attempt of this.attempts) if (this.live(attempt)) attempt.stage = 'abandoned';
      this.subject.resetPromptGuard();
    } else if (op === 'new-supervisor') {
      this.supervisor.dead = true;
      this.tmux.env('session-recreate');
      this.composer = [];
      this.supervisor = this.startSupervisor();
      this.socket = true;
      this.subject.setSocketPath(true);
      for (const attempt of this.attempts) {
        if (!['undelivered', 'sent', 'reply'].includes(attempt.stage)) continue;
        attempt.release = null;
        attempt.stage = 'running';
        attempt.socket!.destroy(codeError('read ECONNRESET', 'ECONNRESET'));
      }
    } else this.tmux.env(op);
  }

  async apply(action: TraceAction): Promise<void> {
    this.seq = action.seq;
    if (action.actor === 'env') {
      this.env(action.op);
      return this.settle(false);
    }
    const wanted = `${action.actor} ${action.op}`;
    const offered = this.offered();
    if (!offered.includes(wanted)) throw new ReplayDivergence(action.seq, wanted, offered);
    const outcome = action.outcome ?? 'ok';
    if (action.actor === 'S') {
      const { injection, presence } = this.supervisor;
      if (action.op === 'presence') {
        this.supervisor.presence = null;
        presence!(outcome);
      } else {
        injection!.echo = outcome === 'ok' ? 'live' : 'mute';
        if (outcome === 'ok') this.echo(this.supervisor);
      }
      return this.settle(true);
    }
    if (action.op === 'start') {
      this.start(action.actor);
      return this.settle(false);
    }
    const attempt = this.latest(action.actor)!;
    if (action.op === 'timeout') {
      attempt.timeoutAsked = true;
      attempt.release = null;
      attempt.stage = 'running';
      await this.advance(attempt.postedAt + DEADLINE_MS - Date.now());
      return this.settle(false);
    }
    this.release(attempt, outcome);
    return this.settle(action.op === 'fallback');
  }

  /** Everybody waits at a hold point or has ended. */
  private quiet(): boolean {
    if (this.attempts.some((attempt) => attempt.stage === 'running')) return false;
    if (this.supervisor.presence || this.supervisor.injection?.echo === 'held') return true;
    return !this.attempts.some((attempt) => attempt.stage === 'sent' && !this.requests.some((request) => request.attempt === attempt))
      && this.requests.every((request) => request.answered || request.supervisor.dead);
  }

  private async turns(count = QUIET_TURNS): Promise<void> {
    for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => { realImmediate(resolve); });
    if (this.fatal) throw this.fatal;
  }

  /** Let real I/O finish; pass fake time only for a step that needs it. */
  private async settle(needsTime: boolean, limitMs = DEADLINE_MS): Promise<void> {
    const began = realNow();
    let passed = 0;
    await this.turns();
    while (!this.quiet()) {
      if (needsTime && passed < limitMs) {
        await this.advance(STEP_MS);
        passed += STEP_MS;
      } else if (needsTime || realNow() - began > 10_000) throw new Error(`Step ${this.seq} never comes to rest: ${this.attempts.map(({ name, stage }) => `${name} ${stage}`).join(', ')}`);
      await this.turns();
    }
    await this.advance(1); // no two requests start in the same millisecond
  }

  post(): Post {
    const { incarnation, menu, payload } = this.tmux.pane;
    if (payload !== this.composer.length) throw new Error('The fake pane and the owners of its copies disagree.');
    return structuredClone({ composer: this.composer, accepted: this.accepted, socket: this.socket, menu, incarnation });
  }

  /** Confirmed injections, each of which posts `turn-started` once. */
  injectedReplies(): number {
    return this.events.filter((event) => event.type === 'reply' && event['reply'] === 'injected').length;
  }

  /** Release everything as `ok`, close a menu, then send one request with the key: does the supervisor know it? */
  async probe(): Promise<string> {
    this.recording = false;
    this.open = true;
    this.tmux.env('menu-close');
    for (const attempt of this.attempts) if (attempt.stage === 'undelivered') attempt.stage = 'abandoned';
    const { injection, presence } = this.supervisor;
    if (injection?.echo === 'held') {
      injection.echo = 'live';
      this.echo(this.supervisor);
    }
    if (presence && this.defect !== 'reservation-kept') {
      this.supervisor.presence = null;
      presence('ok');
    }
    for (const attempt of this.attempts) if (attempt.release && this.live(attempt)) this.release(attempt, 'ok');
    await this.rest();
    let status = 0;
    let body = '';
    const attempt: Attempt = { name: 'P1', actor: 'A', stage: 'running', release: null, postedAt: 0, socket: null, timeoutAsked: true, reservation: KEY };
    const payload = JSON.stringify({ content: PAYLOAD, dedupKey: KEY });
    const [client, server] = duplexPair();
    attempt.socket = client;
    attempt.stage = 'sent';
    const request = this.actual.request({
      method: 'POST', path: '/', createConnection: () => client as never,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'x-overdeck-pty-token': TOKEN },
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => { status = res.statusCode ?? 0; });
    });
    request.end(payload);
    this.arrive(attempt, server);
    await this.rest(() => status !== 0);
    this.fatal ??= new Error('The replay has ended.'); // a late call of this world fails
    if (status === 0) return 'unanswered';
    if (status !== 200) throw new Error(`The probe got ${status}: ${body}`);
    return body.includes('"deduplicated":true') ? 'deduplicated' : 'injected';
  }

  /** Pass a whole injection budget, or less when `until` holds. */
  private async rest(until: () => boolean = () => this.attempts.every((attempt) => !this.live(attempt)) && this.quiet()): Promise<void> {
    await this.turns();
    for (let passed = 0; passed < DEADLINE_MS && !until(); passed += STEP_MS) {
      await this.advance(STEP_MS);
      await this.turns(4);
    }
  }
}

let active: World | null = null;

/** The world the mocked modules talk to. A late call finds its own world, not the newest one. */
export function currentWorld(): World {
  const world = context.getStore()?.world ?? active;
  if (!world) throw new Error('No replay is running, so this call would have left the process.');
  return world;
}

/** Run one trace. A schedule the real code does not follow is reported; anything unknown throws. */
export async function replayTrace(subject: Subject, actual: typeof http, trace: Trace, advance: (ms: number) => Promise<unknown>, defect: Defect = 'none'): Promise<ReplayRow> {
  if (trace.call.dedupKey !== KEY) throw new Error(`The only synthetic key is ${KEY}.`);
  subject.resetPromptGuard();
  const world = active = new World(subject, actual, trace.call, advance, defect);
  let divergence: ReplayRow['divergence'] = null;
  let steps = 0;
  try {
    for (const action of trace.actions) {
      await world.apply(action);
      steps += 1;
    }
  } catch (error) {
    if (!(error instanceof ReplayDivergence)) throw error;
    divergence = { seq: error.seq, wanted: error.wanted, offered: error.offered };
  }
  const events = structuredClone(world.events);
  const post = world.post();
  if (world.turnStartedPosts !== world.injectedReplies() && !divergence) throw new Error(`${trace.id}: ${world.turnStartedPosts} turn-started posts for ${world.injectedReplies()} injections.`);
  const probe = divergence ? null : await world.probe();
  const rules = divergence ? [] : brokenRules({ actions: trace.actions, events, post, probe: probe! }) as string[];
  return { id: trace.id, defect, steps, events, post, probe, rules, divergence };
}
