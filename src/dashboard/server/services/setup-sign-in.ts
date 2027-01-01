/**
 * Signing in without a terminal window (PAN-8317).
 *
 * The provider's own program signs in, in the same kind of terminal as the window of
 * `setup-terminals.ts`, and nobody looks at it. This service reads its text to learn three things: that it
 * ended and how, that it may want an answer, and for the way `code` the page and the code. Nothing else of
 * the text leaves this file: no log, no answer and no file gets it (rule R1 in `antigravity-auth.ts`).
 *
 * What each program prints and asks, and on which system that was seen: docs/SIGN-IN-PROGRAMS.md.
 */
import { lookup } from 'node:dns/promises';

import { SIGN_IN_PROGRAM_OF, SIGN_IN_PROGRAMS, START_ACCOUNTS, type SignInProgram, type SignInRun, type SignInState } from '@overdeck/contracts';

import { invalidateAgySignInCache } from '../../../lib/antigravity-auth.js';
import { invalidateAntigravityServedModels } from '../../../lib/antigravity-served-models.js';
import { readCodingAgentSignIn } from '../../../lib/coding-agent-readiness.js';
import { forgetClaudeLogin } from '../../../lib/first-run-checks.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listWaitingStarts, wakeKeptStart } from '../../../lib/overdeck/kept-start.js';
import { ACCOUNT_PROGRAMS } from '../../../lib/overdeck/start-account.js';
import { getProviderForModel } from '../../../lib/providers.js';
import { shellQuote } from '../../../lib/shell-quote.js';
import {
  closeDashboardTerminal,
  interruptDashboardTerminal,
  listDashboardTerminals,
  readDashboardTerminal,
} from '../../../lib/terminal-backends/dashboard-terminal.js';
import { authTerminalCookie, HIDDEN_AUTH_TERMINAL_PREFIX, isHeadlessAuthHost, startAuthTerminal } from '../routes/codex-auth.js';
import { openSetupTerminal, signInCommandOf, type SetupTerminalError } from './setup-terminals.js';

const READ_EVERY_MS = 1_000;
const NO_ADDRESS_MS = 15_000;
const LIMIT_MS = 10 * 60_000;
const LOOK_UP_EVERY_MS = 10_000;
const LOOK_UP_LIMIT_MS = 3_000;
/** After this time without a sign-in, a good end was none. */
const SIGNED_IN_WITHIN_MS = 30_000;
/** An old good end must not stand in the way of a later sign-in. */
const FORGET_END_MS = 2 * 60_000;
const INTERRUPT_MS = 3_000;
const INTERRUPT_READ_MS = 200;

const STARTED = 'Sign-in started.';
const ENDED = /^Sign-in ended \((\d+)\)\.$/m;

type Way = SignInState['way'];

interface ProgramSignIn {
  readonly host: string;
  /** Where nobody sits at a screen of this computer. Only Codex has a way that needs no answer there. */
  readonly noScreen: Way;
  /** Every line that asks nothing, for the ways without a window. A line that is none of them may be a question. */
  readonly lines: readonly RegExp[];
}

const PROGRAMS: Readonly<Record<SignInProgram, ProgramSignIn>> = {
  claude: {
    host: 'claude.ai',
    noScreen: 'window',
    lines: [
      /^Opening browser to sign in/,
      /^If the browser didn't open, visit:/,
      // It waits with this line also when the browser does the whole sign-in.
      /^Paste code here if prompted >$/,
    ],
  },
  codex: {
    host: 'auth.openai.com',
    noScreen: 'code',
    lines: [
      /^Starting local login server on http:\/\/localhost:\d+\.?$/,
      /^If your browser did not open, navigate to this URL to authenticate:$/,
      /^On a remote or headless machine\? Use /,
      /^Welcome to Codex\b/,
      /^OpenAI's command-line coding agent$/,
      /^Follow these steps to sign in with ChatGPT using device code authorization:$/,
      /^1\. Open this link in your browser and sign in to your account$/,
      /^2\. Enter this one-time code \(expires in \d+ minutes\)$/,
      /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/,
      /^Continue only if you started this login in Codex\./,
    ],
  },
  agy: {
    host: 'accounts.google.com',
    noScreen: 'window',
    lines: [
      /^Opening your browser to sign in with Google/,
      /^If the browser doesn't open automatically, visit:$/,
      /^Waiting for sign-in to complete/,
    ],
  },
};

/** `<program> <system>` of every pair that asks something on the way, so it keeps its window (docs/SIGN-IN-PROGRAMS.md). */
const WINDOW_ONLY: ReadonlySet<string> = new Set<string>();

const CODE_PAGE_ORIGIN = 'https://auth.openai.com';
const ADDRESS = /^https:\/\/\S+$/;
const ONE_TIME_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/;

/** Where the person sits: `noScreen` when a page that this computer opens does not reach them. */
export interface SignInPlace {
  readonly noScreen: boolean;
}

export interface SignInDeps {
  readonly platform: NodeJS.Platform;
  readonly command: (program: SignInProgram, options: { headless: boolean }) => Promise<{ command: string } | SetupTerminalError>;
  readonly openTerminal: (command: string) => Promise<{ sessionName: string }>;
  readonly readTerminal: (name: string) => Promise<string | null>;
  readonly interruptTerminal: (name: string) => Promise<void>;
  readonly closeTerminal: (name: string) => Promise<unknown>;
  readonly listTerminals: () => Promise<string[]>;
  readonly cookieOf: (name: string) => string | null;
  /** The window of the way `window`. */
  readonly openWindow: (program: SignInProgram, place: SignInPlace) => Promise<SignInWindow | SetupTerminalError>;
  /** Names the program that a live conversation uses now; null when it is stopped, archived or gone. */
  readonly programOf: (conversation: string) => string | null;
  readonly canLookUp: (host: string) => Promise<boolean>;
  /** False only for a clear no. */
  readonly signedIn: (program: SignInProgram) => Promise<boolean>;
  /** The program says that it signed in: old answers no longer count, and waiting messages may go out. */
  readonly onEnded: () => void;
  readonly warn: (message: string) => void;
}

export interface SignInWindow {
  readonly sessionName: string;
  readonly cookie: string;
}

/** `trial`: a trial of the first day does not show this sign-in, and the person reads `words` (PAN-8467). */
export type SignInRefusal = { readonly refused: 'not-installed' } | { readonly refused: 'trial'; readonly words: string };

interface Run {
  readonly program: SignInProgram;
  readonly way: Way;
  readonly terminal: string;
  readonly startedAt: number;
  /** Who wants it: Help (null), or a conversation with the program that it had then. */
  readonly openers: Map<string | null, string | null>;
  state: SignInRun['state'];
  page: SignInRun['page'];
  offline: boolean;
  lookedUpAt: number;
  unknownReads: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The program ended, or is being ended: nothing reads the terminal any more. */
  over: boolean;
  ending: Promise<void> | undefined;
}

/** The lines of the program itself. On Windows the typed command stands above its first line. */
function programLines(text: string): string[] {
  const lines = text.split('\n').map((line) => line.trim());
  const start = lines.lastIndexOf(STARTED);
  return start < 0 ? [] : lines.slice(start + 1).filter((line) => line !== '');
}

function pageOf(lines: readonly string[]): SignInRun['page'] {
  const address = lines.find((line) => URL.canParse(line) && new URL(line).origin === CODE_PAGE_ORIGIN);
  const code = lines.find((line) => ONE_TIME_CODE.test(line));
  return address && code ? { address, code } : null;
}

const refusalOf = ({ error, inTrial }: SetupTerminalError): SignInRefusal => (inTrial ? { refused: 'trial', words: error } : { refused: 'not-installed' });

const hiddenCommand = (command: string): string =>
  `sh -c ${shellQuote(`printf '${STARTED}\\n'; { ${command}; }; printf '\\nSign-in ended (%s).\\n' "$?"; sleep 10`)}`;

export interface SignIns {
  state(program: SignInProgram, place: SignInPlace): SignInState;
  /** `conversation`: who wants it; null is Help. A run that is open already stays. */
  open(program: SignInProgram, place: SignInPlace, conversation: string | null): Promise<SignInState | SignInRefusal>;
  /** The page opens once more, which only a new start of the program can do. */
  again(program: SignInProgram, place: SignInPlace, conversation: string | null): Promise<SignInState | SignInRefusal>;
  stop(program: SignInProgram): Promise<void>;
  /** The terminal of the open run, or for the way `window` a new one that is no run. */
  showWindow(program: SignInProgram, place: SignInPlace): Promise<SignInWindow | SignInRefusal>;
  /** A person chose the program of an account, or null: this conversation asks again. */
  accountChosen(program: SignInProgram | null, conversation?: string): Promise<void>;
  /** The server stops. */
  stopAll(): Promise<void>;
  /** The server starts: closes what an earlier process left. */
  sweep(): Promise<void>;
}

export function createSignIns(deps: SignInDeps): SignIns {
  const runs = new Map<SignInProgram, Run>();
  /** One change at a time for each program, so two clicks start one program. */
  const queues = new Map<SignInProgram, Promise<unknown>>();

  function inTurn<T>(program: SignInProgram, change: () => Promise<T>): Promise<T> {
    const turn = (queues.get(program) ?? Promise.resolve()).then(change, change);
    queues.set(program, turn.catch(() => undefined));
    return turn;
  }

  const isLive = (run: Run): boolean => run.state === 'open' || run.state === 'asks';

  function wayOf(program: SignInProgram, { noScreen }: SignInPlace): Way {
    if (WINDOW_ONLY.has(`${program} ${deps.platform}`)) return 'window';
    return noScreen ? PROGRAMS[program].noScreen : 'browser';
  }

  /** A conversation that was stopped, archived or given another program no longer wants it. */
  function isWanted(run: Run): boolean {
    for (const [conversation, program] of run.openers) {
      if (conversation !== null && deps.programOf(conversation) !== program) run.openers.delete(conversation);
    }
    return run.openers.size > 0;
  }

  function addOpener(run: Run, conversation: string | null): void {
    run.openers.set(conversation, conversation === null ? null : deps.programOf(conversation));
  }

  async function lookUp(run: Run): Promise<void> {
    if (Date.now() - run.lookedUpAt < LOOK_UP_EVERY_MS) return;
    run.lookedUpAt = Date.now();
    run.offline = !await deps.canLookUp(PROGRAMS[run.program].host);
  }

  async function closeQuietly(terminal: string): Promise<void> {
    try {
      await deps.closeTerminal(terminal);
    } catch {
      // The error of a terminal can repeat its text.
      deps.warn('[sign-in] a hidden terminal could not be closed');
    }
  }

  /** Ctrl+C first: agy lives on without its terminal. */
  async function endTerminal(terminal: string): Promise<void> {
    await deps.interruptTerminal(terminal).catch(() => undefined);
    const deadline = Date.now() + INTERRUPT_MS;
    while (Date.now() < deadline) {
      const text = await deps.readTerminal(terminal).catch(() => '');
      if (text === null) return;
      if (ENDED.test(programLines(text).join('\n'))) break;
      await new Promise((resolve) => setTimeout(resolve, INTERRUPT_READ_MS));
    }
    await closeQuietly(terminal);
  }

  function endProgram(run: Run): Promise<void> {
    if (!run.over) {
      run.over = true;
      clearTimeout(run.timer);
      run.ending = endTerminal(run.terminal);
    }
    return run.ending ?? Promise.resolve();
  }

  async function dropRun(run: Run): Promise<void> {
    if (runs.get(run.program) === run) runs.delete(run.program);
    await endProgram(run);
    clearTimeout(run.timer);
  }

  const after = (run: Run, ms: number, next: () => unknown): void => {
    run.timer = setTimeout(next, ms);
    run.timer.unref?.();
  };

  async function checkSignedIn(run: Run): Promise<void> {
    const signedIn = await deps.signedIn(run.program).catch(() => true);
    if (runs.get(run.program) !== run) return;
    if (!signedIn) run.state = 'failed';
    else after(run, FORGET_END_MS, () => void dropRun(run));
  }

  async function programEnded(run: Run, exitCode: number | null): Promise<void> {
    run.over = true;
    run.page = null;
    run.state = exitCode === 0 ? 'ended' : 'failed';
    if (run.state === 'ended') {
      after(run, SIGNED_IN_WITHIN_MS, () => void checkSignedIn(run));
      deps.onEnded();
    }
    if (exitCode !== null) await closeQuietly(run.terminal);
  }

  async function readRun(run: Run): Promise<void> {
    if (!isWanted(run)) return inTurn(run.program, () => dropRun(run));
    if (Date.now() - run.startedAt >= LIMIT_MS) {
      run.state = 'timed-out';
      run.page = null;
      return endProgram(run);
    }
    let text: string | null;
    try {
      text = await deps.readTerminal(run.terminal);
    } catch {
      return; // A failed read says nothing about the program.
    }
    if (run.over) return;
    if (text === null) return programEnded(run, null);
    const lines = programLines(text);
    const end = ENDED.exec(lines.join('\n'));
    if (end) return programEnded(run, Number(end[1]));

    const hasAddress = lines.some((line) => ADDRESS.test(line));
    const known = (line: string): boolean => ADDRESS.test(line) || PROGRAMS[run.program].lines.some((pattern) => pattern.test(line));
    run.unknownReads = lines.every(known) ? 0 : run.unknownReads + 1;
    const late = !hasAddress && Date.now() - run.startedAt >= NO_ADDRESS_MS;
    run.state = run.unknownReads >= 2 || late ? 'asks' : 'open';
    if (run.way === 'code') run.page = pageOf(lines);
  }

  async function watch(run: Run): Promise<void> {
    void lookUp(run);
    await readRun(run).catch(() => deps.warn(`[sign-in] the run of ${run.program} could not be read`));
    if (!run.over) after(run, READ_EVERY_MS, () => void watch(run));
  }

  async function start(program: SignInProgram, way: Way, openers: Run['openers']): Promise<SignInRefusal | null> {
    const built = await deps.command(program, { headless: way === 'code' });
    if ('error' in built) {
      deps.warn(`[sign-in] ${built.error}`);
      return refusalOf(built);
    }
    const { sessionName } = await deps.openTerminal(hiddenCommand(built.command));
    const run: Run = {
      program, way, openers, terminal: sessionName, startedAt: Date.now(), state: 'open', page: null,
      offline: false, lookedUpAt: -Infinity, unknownReads: 0, timer: undefined, over: false, ending: undefined,
    };
    runs.set(program, run);
    void lookUp(run);
    after(run, READ_EVERY_MS, () => void watch(run));
    return null;
  }

  function state(program: SignInProgram, place: SignInPlace): SignInState {
    const way = wayOf(program, place);
    const run = runs.get(program);
    if (!run || run.way !== way) return { way, run: null };
    if (!isLive(run)) {
      if (!isWanted(run)) {
        void dropRun(run);
        return { way, run: null };
      }
      // Nobody watches it any more, and the page says when the connection is back.
      void lookUp(run);
    }
    return { way, run: { state: run.state, offline: run.offline, page: run.page } };
  }

  function begin(program: SignInProgram, place: SignInPlace, conversation: string | null, fresh: boolean): Promise<SignInState | SignInRefusal> {
    return inTurn(program, async () => {
      const way = wayOf(program, place);
      if (way === 'window') return state(program, place);
      const old = runs.get(program);
      if (old && isLive(old) && old.way === way && !fresh) {
        addOpener(old, conversation);
        return state(program, place);
      }
      if (old) await dropRun(old);
      const openers: Run['openers'] = new Map(old?.openers);
      openers.set(conversation, conversation === null ? null : deps.programOf(conversation));
      return await start(program, way, openers) ?? state(program, place);
    });
  }

  const stop = (program: SignInProgram): Promise<void> => inTurn(program, async () => {
    const run = runs.get(program);
    if (run) await dropRun(run);
  });

  return {
    state,
    open: (program, place, conversation) => begin(program, place, conversation, false),
    again: (program, place, conversation) => begin(program, place, conversation, true),
    stop,
    async showWindow(program, place) {
      const run = runs.get(program);
      if (run && isLive(run) && run.way === wayOf(program, place)) {
        const cookie = deps.cookieOf(run.terminal);
        if (cookie) return { sessionName: run.terminal, cookie };
      }
      const opened = await deps.openWindow(program, place);
      if (!('error' in opened)) return opened;
      deps.warn(`[sign-in] ${opened.error}`);
      return refusalOf(opened);
    },
    async accountChosen(program, conversation) {
      await Promise.all([...runs.values()].map((run) => {
        if (run.program === program) return undefined;
        // A choice ends what Help opened; going back to the question ends what this conversation opened.
        run.openers.delete(program === null ? conversation ?? null : null);
        return isWanted(run) ? undefined : inTurn(run.program, () => dropRun(run));
      }));
    },
    async stopAll() {
      await Promise.all(SIGN_IN_PROGRAMS.map(stop));
    },
    async sweep() {
      await Promise.all((await deps.listTerminals()).map(endTerminal));
    },
  };
}

async function canLookUp(host: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), LOOK_UP_LIMIT_MS); });
  try {
    return await Promise.race([lookup(host).then(() => true, () => false), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The harness and the provider: Claude Code can also run a model of ChatGPT, with the sign-in of Codex. */
function programOfConversation(name: string): string | null {
  const conv = getConversationByName(name);
  if (!conv || conv.status !== 'active' || conv.archivedAt) return null;
  return `${conv.harness ?? 'claude-code'} ${conv.model ? getProviderForModel(conv.model).name : ''}`;
}

function forgetSignInAnswers(): void {
  forgetClaudeLogin();
  invalidateAgySignInCache();
  invalidateAntigravityServedModels();
}

let shared: SignIns | null = null;

/** The sign-ins of this process: one run for each program. */
export function sharedSignIns(): SignIns {
  shared ??= createSignIns({
    platform: process.platform,
    command: (program, options) => signInCommandOf(program, options),
    openTerminal: (command) => startAuthTerminal(command, { hidden: true }),
    readTerminal: (name) => readDashboardTerminal(name),
    interruptTerminal: (name) => interruptDashboardTerminal(name),
    closeTerminal: (name) => closeDashboardTerminal(name),
    listTerminals: () => listDashboardTerminals(HIDDEN_AUTH_TERMINAL_PREFIX),
    cookieOf: authTerminalCookie,
    openWindow: (program, { noScreen }) => openSetupTerminal(program, { headless: () => noScreen || isHeadlessAuthHost() }),
    programOf: programOfConversation,
    canLookUp,
    signedIn: async (program) => {
      forgetSignInAnswers();
      const { harness, provider } = ACCOUNT_PROGRAMS[START_ACCOUNTS.find((account) => SIGN_IN_PROGRAM_OF[account] === program)!];
      return (await readCodingAgentSignIn(harness, provider))?.ok !== false;
    },
    onEnded: () => {
      forgetSignInAnswers();
      // After five minutes the start driver looks only every 30 s.
      for (const name of listWaitingStarts()) wakeKeptStart(name);
    },
    warn: (message) => console.warn(message),
  });
  return shared;
}
