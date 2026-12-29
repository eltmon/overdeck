/**
 * PAN-7965: an in-memory tmux server and a schedule driver for the real
 * `sendKeysDedup` and `completeKeyedSubmit`.
 *
 * The fake runs each request as one indivisible step, as the pilot's contract
 * requires, and refuses every command it does not know before it changes
 * anything. It never starts a process and never opens a socket. The driver
 * holds each request of each caller until the trace releases it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type Actor = 'A' | 'B';
export interface TraceAction { seq: number; actor: Actor | 'env'; op: string; outcome?: string }
export interface MarkerState { pending: string; terminal: boolean; poison: boolean; target: number; payloadState: string }
export interface WorldState extends MarkerState {
  incarnation: number; dead: boolean; menu: boolean; composerPayload: number; composerForeign: boolean; accepted: Record<string, number>;
}
export interface Trace {
  id: string; initial: MarkerState; actions: TraceAction[];
  requires: { before: number; state: Partial<WorldState> }[];
  expect: { events: ObserverEvent[]; post: Partial<WorldState> };
}
export type ObserverEvent =
  | { type: 'paste'; actor: Actor; incarnation: number; landed: boolean }
  | { type: 'enter'; actor: Actor; incarnation: number; payload: number; foreign: boolean; menu: boolean }
  | { type: 'result'; actor: Actor; result: string };
export interface MarkerChange { actor: Actor; marker: string; from: string; to: string }

/** Deliberate defects of the terminal, for negative controls only. */
export type Defect = 'none' | 'terminal-guard-disabled' | 'poison-trusted' | 'target-change-ignored';

export interface Subject {
  sendKeysDedup(session: string, text: string, key: string): Promise<string>;
  completeKeyedSubmit(session: string, key: string): Promise<void>;
}

export const SESSION = 'synthetic-session';
export const KEY = 'synthetic-key';
export const PAYLOAD = 'synthetic wake message';
/** Starts the one output line that carries the exported rows. */
export const ROWS_MARK = 'BLOOD_DELIVERY_ROWS ';
const OPERATOR_TEXT = 'operator note';
const PID_BASE = 4000;

const OPTIONS: Record<string, keyof MarkerState> = {
  [`@overdeck-dedup-${KEY}`]: 'terminal',
  [`@overdeck-dedup-pending-${KEY}`]: 'pending',
  [`@overdeck-dedup-poison-${KEY}`]: 'poison',
  [`@overdeck-dedup-target-${KEY}`]: 'target',
  [`@overdeck-dedup-payload-state-${KEY}`]: 'payloadState',
};

const MENU = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
];

export class UnhandledTmuxCommand extends Error {
  constructor(args: readonly string[]) {
    super(`The fake terminal does not know this command: ${args.join(' ')}`);
    this.name = 'UnhandledTmuxCommand';
  }
}

export class ReplayDivergence extends Error {
  constructor(readonly seq: number, readonly wanted: string, readonly offered: string[]) {
    super(`Step ${seq} wants ${wanted}, but the real code offers ${offered.join(', ') || 'nothing'}`);
    this.name = 'ReplayDivergence';
  }
}

type Effect = () => void;

export class FakeTmux {
  readonly markers = new Map<keyof MarkerState, string>();
  readonly events: ObserverEvent[] = [];
  readonly markerChanges: MarkerChange[] = [];
  readonly accepted: Record<string, number> = {};
  readonly pane = { incarnation: 1, dead: false, menu: false, payload: 0, foreign: false };
  private readonly buffers = new Map<string, string>();

  constructor(private readonly defect: Defect = 'none') {}

  private pid(incarnation = this.pane.incarnation): string {
    return String(PID_BASE + (this.defect === 'target-change-ignored' ? 1 : incarnation));
  }

  seed(initial: MarkerState): void {
    if (initial.pending) this.markers.set('pending', initial.pending);
    if (initial.terminal) this.markers.set('terminal', '1');
    if (initial.poison) this.markers.set('poison', '1');
    if (initial.target) this.markers.set('target', this.pid(initial.target));
    if (initial.payloadState !== 'unset') this.markers.set('payloadState', initial.payloadState);
  }

  /** Run one request. A command list is checked in full before its first effect. */
  execute(args: readonly string[], actor: Actor, op = '', files = new Map<string, string>()): string {
    const [name] = args;
    if (name === 'load-buffer' && args[1] === '-b' && args.length === 4) {
      this.buffers.set(args[2]!, files.get(args[3]!) ?? '');
      return '';
    }
    if (name === 'delete-buffer' && args[1] === '-b' && args.length === 3) {
      this.buffers.delete(args[2]!);
      return '';
    }
    if (name === 'show-option') return this.show(args, op);
    if (name === 'display-message') return this.display(args);
    if (name === 'capture-pane') {
      if (args.length !== 4 || args[1] !== '-t' || args[2] !== SESSION || args[3] !== '-p') throw new UnhandledTmuxCommand(args);
      return this.screen().lines.join('\n');
    }
    if (name === 'if-shell') {
      if (args.length !== 5 || args[1] !== '-t' || args[2] !== SESSION) throw new UnhandledTmuxCommand(args);
      const clauses = args[3]!.split(' && ').map((clause) => this.condition(clause));
      const effects = args[4]!.split(' ; ').map((command) => this.effect(command.split(' ').map((word) => word.replace(/^'(.*)'$/, '$1')), actor));
      if (clauses.every((clause) => clause())) for (const run of effects) run();
      return '';
    }
    if (name === 'set-option') {
      const commands: string[][] = [[]];
      for (const word of args) word === ';' ? commands.push([]) : commands.at(-1)!.push(word);
      for (const run of commands.map((command) => this.effect(command, actor))) run();
      return '';
    }
    throw new UnhandledTmuxCommand(args);
  }

  private option(name: string | undefined, args: readonly string[]): keyof MarkerState {
    const marker = name !== undefined && Object.hasOwn(OPTIONS, name) ? OPTIONS[name] : undefined;
    if (!marker) throw new UnhandledTmuxCommand(args);
    return marker;
  }

  private show(args: readonly string[], op: string): string {
    if (args.length !== 5 || args[1] !== '-qv' || args[2] !== '-t' || args[3] !== SESSION) throw new UnhandledTmuxCommand(args);
    const marker = this.option(args[4], args);
    if (this.defect === 'poison-trusted' && marker === 'poison') return '';
    if (this.defect === 'terminal-guard-disabled' && op === 'read-claim-terminal') return '';
    return this.markers.get(marker) ?? '';
  }

  private display(args: readonly string[]): string {
    if (args.length !== 5 || args[1] !== '-p' || args[2] !== '-t' || args[3] !== SESSION) throw new UnhandledTmuxCommand(args);
    if (args[4] === '#{pane_pid} #{pane_dead}') return `${this.pid()} ${this.pane.dead ? 1 : 0}`;
    if (args[4] === '#{cursor_y}') return String(this.screen().cursorY);
    throw new UnhandledTmuxCommand(args);
  }

  private condition(clause: string): () => boolean {
    const show = `\\$\\(tmux show-option -qv -t ${SESSION} (\\S+)\\)`;
    const display = `\\$\\(tmux display-message -p -t ${SESSION} '#\\{(pane_dead|pane_pid)\\}'\\)`;
    const unset = new RegExp(`^test -(z|n) "${show}"$`).exec(clause);
    if (unset) {
      const marker = this.option(unset[2], [clause]);
      if (marker === 'terminal' && this.defect === 'terminal-guard-disabled') return () => true;
      return () => ((this.markers.get(marker) ?? '') === '') === (unset[1] === 'z');
    }
    const claim = new RegExp(`^test "${show}" = '([^']*)'$`).exec(clause);
    if (claim) {
      const marker = this.option(claim[1], [clause]);
      return () => (this.markers.get(marker) ?? '') === claim[2];
    }
    if (new RegExp(`^test "${display}" = "0"$`).exec(clause)?.[1] === 'pane_dead') return () => !this.pane.dead;
    const target = new RegExp(`^test "${display}" = "${show}"$`).exec(clause);
    if (target?.[1] === 'pane_pid') {
      const marker = this.option(target[2], [clause]);
      return () => this.pid() === (this.markers.get(marker) ?? '');
    }
    throw new UnhandledTmuxCommand([clause]);
  }

  private setMarker(actor: Actor, marker: keyof MarkerState, value: string): void {
    const from = this.markers.get(marker) ?? '';
    if (from !== value) this.markerChanges.push({ actor, marker, from, to: value });
    if (value === '') this.markers.delete(marker);
    else this.markers.set(marker, value);
  }

  private effect(command: readonly string[], actor: Actor): Effect {
    const text = command.join(' ');
    if (command[0] === 'send-keys' && text === `send-keys -t ${SESSION} C-m`) return () => this.enter(actor);
    if (command[0] === 'paste-buffer' && command[1] === '-b' && command.slice(3).join(' ') === `-p -t ${SESSION}`) {
      const buffer = command[2]!;
      return () => this.paste(actor, buffer);
    }
    if (command[0] === 'set-option') {
      const flags = command.slice(1, command.indexOf('-t'));
      const [session, name, value, ...rest] = command.slice(command.indexOf('-t') + 1);
      const marker = this.option(name, command);
      if (session === SESSION && rest.length === 0) {
        if (flags.join() === '-u' && value === undefined) return () => this.setMarker(actor, marker, '');
        if (flags.join() === '-F' && value === '#{pane_pid}') return () => this.setMarker(actor, marker, this.pid());
        if (flags.length === 0 && value) return () => this.setMarker(actor, marker, value);
      }
    }
    throw new UnhandledTmuxCommand(command);
  }

  private paste(actor: Actor, buffer: string): void {
    if (this.buffers.get(buffer) !== PAYLOAD) throw new Error('The pasted buffer does not hold the synthetic message.');
    const landed = !this.pane.dead && !this.pane.menu; // a menu swallows a paste; a dead pane has no reader
    if (landed) this.pane.payload += 1;
    this.events.push({ type: 'paste', actor, incarnation: this.pane.incarnation, landed });
  }

  private enter(actor: Actor): void {
    const { incarnation, menu, payload, foreign } = this.pane;
    this.events.push({ type: 'enter', actor, incarnation, payload: menu ? 0 : payload, foreign: !menu && foreign, menu });
    if (menu) {
      this.pane.menu = false;
      return;
    }
    if (payload > 0) this.accepted[incarnation] = (this.accepted[incarnation] ?? 0) + payload;
    Object.assign(this.pane, { payload: 0, foreign: false });
  }

  screen(): { lines: string[]; cursorY: number } {
    if (this.pane.menu) return { lines: MENU, cursorY: 2 };
    const typed = [...Array<string>(this.pane.payload).fill(PAYLOAD), ...(this.pane.foreign ? [OPERATOR_TEXT] : [])];
    return { lines: ['older terminal output', '───────────── synthetic ──', `❯ ${typed.join(' ')}`, 'status line'], cursorY: 2 };
  }

  env(op: string): void {
    const fresh = { incarnation: this.pane.incarnation + 1, dead: false, menu: false, payload: 0, foreign: false };
    if (op === 'pane-die') this.pane.dead = true;
    else if (op === 'pane-replace') Object.assign(this.pane, fresh);
    else if (op === 'session-recreate') {
      Object.assign(this.pane, fresh);
      this.markers.clear();
    } else if (op === 'menu-open') this.pane.menu = true;
    else if (op === 'menu-close') this.pane.menu = false;
    else if (op === 'operator-type') this.pane.foreign = true;
    else if (op === 'composer-clear') Object.assign(this.pane, { payload: 0, foreign: false });
    else throw new Error(`Unknown env operation ${op}`);
  }
}

interface Request { signature: string; args: readonly string[]; resolve(value: { stdout: string }): void; reject(error: Error): void }
interface Attempt {
  actor: Actor; number: number; stage: 'send' | 'complete'; requests: Request[]; seen: number;
  result: string | null; crashed: boolean; provisional: boolean; sawMenu: boolean;
}

/** Which operation a set of waiting requests is, per stage of the protocol. */
const OPERATIONS: Record<Attempt['stage'], Record<string, string>> = {
  send: {
    'show poison': 'verify-clear', 'set list': 'repair', 'show payloadState,show pending,show terminal': 'repair-verify',
    'clear poison': 'clear-poison', 'guarded paste': 'paste', 'show target': 'read-target-marker', pane: 'read-target-pane',
    'show payloadState': 'read-payload-state', 'cursor,screen': 'capture-composer', 'guarded repaste': 'repaste',
    'show pending,show target,show terminal': 'read-repaste', 'show pending': 'read-claim-pending', 'show terminal': 'read-claim-terminal',
  },
  complete: {
    pane: 'read-pre-target', 'show pending': 'read-pre-pending', menu: 'capture-menu', 'guarded enter': 'submit',
    'pane,show pending,show target,show terminal': 'post-read', 'clear poison': 'clear-poison', 'show poison': 'verify-clear',
    'set list': 'rollback', 'show payloadState,show pending,show terminal': 'rollback-verify',
  },
};

function signatureOf(args: readonly string[]): string {
  if (args[0] === 'show-option') return `show ${OPTIONS[args[4] ?? ''] ?? '?'}`;
  if (args[0] === 'display-message') return args[4] === '#{cursor_y}' ? 'cursor' : 'pane';
  if (args[0] === 'capture-pane') return 'screen';
  if (args[0] === 'set-option') return args[1] === '-u' && !args.includes(';') && OPTIONS[args[4] ?? ''] === 'poison' ? 'clear poison' : 'set list';
  if (args[0] === 'if-shell') return `guarded ${args[4]?.startsWith('send-keys') ? 'enter' : args[3]?.startsWith('test -z') ? 'paste' : 'repaste'}`;
  return `unknown ${args.join(' ')}`;
}

function resultOf(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'KeyedMarkerVerificationError') return 'error:marker-unverified';
  if (name === 'KeyedSubmitTargetDeadError') return 'error:target-dead';
  if (name === 'KeyedSubmitBlockedMenuError') return 'error:blocked-menu';
  return 'error:other';
}

/** Which caller of which replay runs the current code. A late call finds its own replay, not the newest one. */
const callers = new AsyncLocalStorage<{ replay: DeliveryReplay; attempt: Attempt }>();

export class DeliveryReplay {
  readonly tmux: FakeTmux;
  readonly files = new Map<string, string>();
  readonly violations = new Set<string>();
  private readonly current = new Map<Actor, Attempt>();
  private readonly counts = { A: 0, B: 0 };
  private readonly claims = new Map<string, string>();
  private fatal: Error | null = null;
  private confirmedOn = 0;

  constructor(
    private readonly subject: Subject,
    initial: MarkerState,
    private readonly advance: (ms: number) => Promise<unknown>,
    defect: Defect = 'none',
  ) {
    this.tmux = new FakeTmux(defect);
    this.tmux.seed(initial);
  }

  // --- The seams that the mocked modules call. ---

  request = (args: readonly string[]): Promise<{ stdout: string }> => {
    const attempt = callers.getStore()?.attempt;
    if (!attempt) return Promise.reject(this.fail(new Error('A tmux request came from outside a caller.')));
    if (attempt.crashed) return new Promise(() => {});
    if (args[0] === 'load-buffer' || args[0] === 'delete-buffer') {
      return Promise.resolve({ stdout: this.tmux.execute(args, attempt.actor, '', this.files) });
    }
    return this.hold(attempt, signatureOf(args), args);
  };

  capturePane = async (): Promise<string> => {
    const attempt = callers.getStore()?.attempt;
    if (!attempt) throw this.fail(new Error('A capture came from outside a caller.'));
    if (attempt.crashed) return new Promise(() => {});
    return (await this.hold(attempt, 'menu', ['capture-pane', '-t', SESSION, '-p'])).stdout;
  };

  private hold(attempt: Attempt, signature: string, args: readonly string[]): Promise<{ stdout: string }> {
    return new Promise((resolve, reject) => { attempt.requests.push({ signature, args, resolve, reject }); });
  }

  private fail(error: Error): Error {
    this.fatal ??= error;
    return error;
  }

  // --- The schedule. ---

  private begin(actor: Actor): Attempt {
    this.counts[actor] += 1;
    const attempt: Attempt = { actor, number: this.counts[actor], stage: 'send', requests: [], seen: 0, result: null, crashed: false, provisional: false, sawMenu: false };
    this.current.set(actor, attempt);
    void callers.run({ replay: this, attempt }, async () => {
      try {
        const phase = await this.subject.sendKeysDedup(SESSION, PAYLOAD, KEY);
        if (phase === 'deduplicated') return this.finish(attempt, 'deduplicated');
        attempt.stage = 'complete';
        await this.subject.completeKeyedSubmit(SESSION, KEY);
        this.finish(attempt, 'submitted');
      } catch (error) {
        this.finish(attempt, resultOf(error));
      }
    });
    return attempt;
  }

  private finish(attempt: Attempt, result: string): void {
    attempt.result = result;
    this.tmux.events.push({ type: 'result', actor: attempt.actor, result });
    if (result.startsWith('error:')) return;
    if (attempt.provisional) this.violations.add('provisional-success');
    if (Object.keys(this.tmux.accepted).length === 0) this.violations.add('false-success');
    this.confirmedOn = this.tmux.pane.incarnation;
  }

  /** Let the caller run until it waits for a request or ends; pass its settle wait. */
  private async settle(attempt: Attempt): Promise<void> {
    for (const ms of [0, 0, 0, 300, 0, 0]) {
      if (this.fatal) throw this.fatal;
      if (attempt.requests.length > 0 || attempt.result !== null) return;
      await this.advance(ms);
    }
    if (attempt.requests.length === 0 && attempt.result === null) throw new Error(`Caller ${attempt.actor} neither asks nor ends.`);
  }

  /** The operations the real code is waiting for, for one caller. */
  private offered(attempt: Attempt): string[] {
    const signatures = attempt.requests.map((request) => request.signature).sort().join();
    if (attempt.stage === 'send' && attempt.seen === 0 && signatures === 'show poison') return ['read-poison'];
    if (attempt.stage === 'send' && signatures === 'show pending,show terminal') return ['read-claim-pending', 'read-claim-terminal'];
    const op = OPERATIONS[attempt.stage][signatures];
    return op ? [op] : [];
  }

  private async ready(actor: Actor): Promise<Attempt> {
    const last = this.current.get(actor);
    const attempt = last && last.result === null && !last.crashed ? last : this.begin(actor);
    await this.settle(attempt);
    return attempt;
  }

  async apply(action: TraceAction): Promise<void> {
    if (action.actor === 'env') {
      if (action.op !== 'crash') return this.tmux.env(action.op);
      for (const attempt of this.current.values()) attempt.crashed = true;
      return;
    }
    const attempt = await this.ready(action.actor);
    const offered = this.offered(attempt);
    if (!offered.includes(action.op)) throw new ReplayDivergence(action.seq, `${action.actor} ${action.op}`, offered);
    const single = action.op === 'read-claim-pending' ? 'show pending' : action.op === 'read-claim-terminal' ? 'show terminal' : null;
    const taken = attempt.requests.filter((request) => single === null || request.signature === single);
    attempt.requests = attempt.requests.filter((request) => !taken.includes(request));
    attempt.seen += taken.length;
    this.observe(attempt, action);
    const before = this.tmux.events.length;
    for (const request of taken) this.release(attempt, action, request);
    for (const event of this.tmux.events.slice(before)) if (event.type === 'enter') this.judgeEnter(attempt, event);
    await this.advance(0);
    if (this.fatal) throw this.fatal;
  }

  private release(attempt: Attempt, action: TraceAction, request: Request): void {
    const outcome = action.outcome ?? 'ok';
    const failed = outcome === 'fail' || outcome === 'lost-before'
      || (outcome === 'fail-target' && request.signature === 'pane') || (outcome === 'fail-terminal' && request.signature === 'show terminal');
    if (failed && request.signature === 'menu') return request.resolve({ stdout: '' }); // the real capturePane returns '' on failure
    if (failed) return request.reject(new Error('synthetic tmux failure'));
    if (outcome === 'stale') return request.resolve({ stdout: '1' });
    let stdout: string;
    try {
      stdout = this.tmux.execute(request.args, attempt.actor, action.op, this.files);
    } catch (error) {
      return request.reject(this.fail(error as Error));
    }
    this.nameClaim(attempt);
    if (outcome === 'lost-after') request.reject(new Error('synthetic lost reply'));
    else request.resolve({ stdout });
  }

  /** Give a new claim its synthetic name: caller and attempt, never the random send id. */
  private nameClaim(attempt: Attempt): void {
    const claim = this.tmux.markers.get('pending');
    if (claim && claim !== 'seed' && !this.claims.has(claim)) this.claims.set(claim, `${attempt.actor}${attempt.number}`);
  }

  // --- What an observer outside the protocol sees. ---

  private observe(attempt: Attempt, action: TraceAction): void {
    const { terminal, poison, target, incarnation, menu } = this.state();
    if ((action.op === 'read-claim-terminal' || action.op === 'read-repaste') && action.outcome === 'ok') attempt.provisional = terminal && poison;
    if (action.op === 'post-read') attempt.provisional = terminal && target !== incarnation;
    if (action.op === 'capture-menu' && action.outcome === 'ok') attempt.sawMenu = menu;
  }

  private judgeEnter(attempt: Attempt, event: Extract<ObserverEvent, { type: 'enter' }>): void {
    const total = this.tmux.accepted[event.incarnation] ?? 0;
    if (event.payload > 0 && total > 1) {
      this.violations.add('duplicate-live');
      if (total > event.payload && this.confirmedOn === event.incarnation) this.violations.add('duplicate-confirmed');
    }
    if (event.foreign && event.payload === 0) {
      this.violations.add('stray-enter');
      const lastPaste = this.tmux.events.findLast((earlier) => earlier.type === 'paste');
      if (lastPaste?.incarnation !== event.incarnation) this.violations.add('stray-enter-after-replacement');
    }
    if (event.menu) this.violations.add(attempt.sawMenu ? 'enter-into-observed-menu' : 'enter-into-unobserved-menu');
  }

  private claimName(value: string): string {
    return value === '' || value === 'seed' ? value : this.claims.get(value) ?? 'unknown';
  }

  state(): WorldState {
    const { markers, pane, accepted } = this.tmux;
    return {
      pending: this.claimName(markers.get('pending') ?? ''),
      terminal: markers.has('terminal'),
      poison: markers.has('poison'),
      target: markers.has('target') ? Number(markers.get('target')) - PID_BASE : 0,
      payloadState: markers.get('payloadState') ?? 'unset',
      incarnation: pane.incarnation,
      dead: pane.dead,
      menu: pane.menu,
      composerPayload: pane.payload,
      composerForeign: pane.foreign,
      accepted: { ...accepted },
    };
  }

  /** Run fault-free callers one after another until one succeeds: does the key recover on a ready pane? */
  async recover(attempts = 3): Promise<boolean> {
    await this.apply({ seq: 0, actor: 'env', op: 'crash' });
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const running = await this.ready('A');
      while (running.result === null) {
        await this.apply({ seq: 0, actor: 'A', op: this.offered(running)[0] ?? 'nothing', outcome: 'ok' });
        await this.settle(running);
      }
      if (!running.result.startsWith('error:')) return true;
    }
    return false;
  }

  markerChanges(): MarkerChange[] {
    return this.tmux.markerChanges.map((change) => (
      change.marker === 'pending' ? { ...change, from: this.claimName(change.from), to: this.claimName(change.to) } : change));
  }
}

let active: DeliveryReplay | null = null;

/** The replay the mocked modules talk to. */
export function currentReplay(): DeliveryReplay {
  const replay = callers.getStore()?.replay ?? active;
  if (!replay) throw new Error('No replay is running, so this tmux call would have reached a real terminal.');
  return replay;
}

export interface ReplayRow {
  id: string; steps: number; events: ObserverEvent[]; markerChanges: MarkerChange[]; post: WorldState; violations: string[];
  counts: { pastes: number; enters: number; blankEnters: number; acceptedCopies: number; successes: number; errors: number };
  divergence: { seq: number; wanted: string; offered: string[] } | null;
  unmetRequirements: number[];
  /** Whether fault-free callers deliver afterwards; null when the pane is not ready or the schedule diverged. */
  recovers: boolean | null;
}

/**
 * Run one trace. A late request of an abandoned caller meets the fake of its own
 * replay and never a real terminal. A divergence ends the schedule and is reported; an unknown command throws.
 */
export async function replayTrace(subject: Subject, trace: Trace, advance: (ms: number) => Promise<unknown>, defect: Defect = 'none'): Promise<ReplayRow> {
  const replay = new DeliveryReplay(subject, trace.initial, advance, defect);
  active = replay;
  const unmetRequirements: number[] = [];
  let divergence: ReplayRow['divergence'] = null;
  let steps = 0;
  const check = (position: number) => {
    const state = replay.state();
    for (const need of trace.requires) {
      if (need.before === position && !matches(state, need.state)) unmetRequirements.push(position);
    }
  };
  try {
    for (const action of trace.actions) {
      check(action.seq);
      await replay.apply(action);
      steps += 1;
    }
    check(trace.actions.length + 1);
  } catch (error) {
    if (!(error instanceof ReplayDivergence)) throw error;
    divergence = { seq: error.seq, wanted: error.wanted, offered: error.offered };
  }
  const events = [...replay.tmux.events];
  const enters = events.filter((event) => event.type === 'enter');
  const results = events.filter((event) => event.type === 'result');
  const row: ReplayRow = {
    id: trace.id, steps, events, markerChanges: replay.markerChanges(), post: replay.state(), violations: [...replay.violations].sort(),
    counts: {
      pastes: events.filter((event) => event.type === 'paste').length,
      enters: enters.length,
      blankEnters: enters.filter((event) => event.payload === 0 && !event.foreign && !event.menu).length,
      acceptedCopies: Object.values(replay.tmux.accepted).reduce((sum, copies) => sum + copies, 0),
      successes: results.filter((event) => !event.result.startsWith('error:')).length,
      errors: results.filter((event) => event.result.startsWith('error:')).length,
    },
    divergence,
    unmetRequirements,
    recovers: null,
  };
  if (!divergence && !row.post.dead && !row.post.menu) row.recovers = await replay.recover();
  return row;
}

/** Every field the pattern names has the same value in the state. */
export function matches(state: WorldState, pattern: Partial<WorldState>): boolean {
  return Object.entries(pattern).every(([key, value]) => JSON.stringify(state[key as keyof WorldState]) === JSON.stringify(value));
}
