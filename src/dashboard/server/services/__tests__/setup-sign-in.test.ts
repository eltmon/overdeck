/** PAN-8317: a sign-in without a window, with a stand-in for its terminal. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SIGN_IN_PROGRAMS, type SignInProgram, type SignInState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDashboardTerminal, interruptDashboardTerminal, openDashboardTerminal, readDashboardTerminal,
  typeSecretIntoDashboardTerminal,
} from '../../../../lib/terminal-backends/dashboard-terminal.js';
import { getManagedTmuxSocketName } from '../../../../lib/tmux.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import { ownTestHome, removeTestHome } from '../../../../../tests/helpers/test-tmux-servers.js';
import { createSignIns, type SignInDeps } from '../setup-sign-in.js';
import { signInCommandOf } from '../setup-terminals.js';

/** The lines of docs/SIGN-IN-PROGRAMS.md. */
const PRINTS: Record<SignInProgram, string> = {
  claude: "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z=1\nPaste code here if prompted >",
  codex: 'Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?a=1\n\nOn a remote or headless machine? Use `codex login --device-auth` instead.',
  agy: "Opening your browser to sign in with Google...\nIf the browser doesn't open automatically, visit:\n\n  https://accounts.google.com/o/oauth2/auth?a=1\n\nWaiting for sign-in to complete...",
};
const DEVICE = "Welcome to Codex [v0.180.0]\nOpenAI's command-line coding agent\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   AB12-CD345\n\nContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.";
/** The two that want a code from the page, without a screen. */
const PASTE = {
  claude: PRINTS.claude,
  agy: 'Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?a=1\n\nPaste the authorization code (or full callback URL) and press enter:',
};
const ADDRESS = { claude: 'https://claude.ai/oauth/authorize?z=1', agy: 'https://accounts.google.com/o/oauth2/auth?a=1' };
const CODE = 'made-up-code-7f3a#state-91';
const HERE = { noScreen: false };
const AWAY = { noScreen: true };

function setUp(overrides: Partial<SignInDeps> = {}) {
  const terminals = new Map<string, string>();
  const events: string[] = [];
  const conversations = new Map<string, string>([['conv', 'claude-code anthropic']]);
  const facts = { online: true, signedIn: true, screen: null as boolean | null };
  const typed: [string, string][] = [];
  const deps: SignInDeps = {
    platform: 'linux',
    command: async (program, { headless }) => ({ command: `${program} login${headless ? ' --device-auth' : ''}` }),
    openTerminal: async (command, { screen }) => {
      facts.screen = screen;
      const sessionName = `reauth-hidden-${events.filter((event) => event.startsWith('open')).length + 1}`;
      events.push(`open ${command.includes('--device-auth') ? 'headless ' : ''}${/\{ (\w+) login/.exec(command)![1]}`);
      terminals.set(sessionName, 'Sign-in started.\n');
      return { sessionName };
    },
    readTerminal: async (name) => terminals.get(name) ?? null,
    typeCode: async (name, code) => { typed.push([name, code]); },
    interruptTerminal: async (name) => { events.push(`ctrl-c ${name}`); },
    closeTerminal: async (name) => { events.push(`close ${name}`); terminals.delete(name); },
    listTerminals: async () => [...terminals.keys()],
    cookieOf: (name) => `cookie of ${name}`,
    openWindow: async () => ({ sessionName: 'reauth-window', cookie: 'cookie of the window' }),
    programOf: (name) => conversations.get(name) ?? null,
    canLookUp: async () => facts.online,
    signedIn: async () => facts.signedIn,
    onEnded: () => { events.push('ended'); },
    warn: (message) => { events.push(`warn ${message}`); },
    ...overrides,
  };
  const signIns = createSignIns(deps);
  const latest = () => [...terminals.keys()].at(-1)!;
  return {
    signIns, terminals, events, conversations, facts, typed,
    /** The terminal shows the typed code: Claude Code behind its prompt, agy on the line below. */
    echoes: (program: 'claude' | 'agy') => {
      const name = latest();
      terminals.set(name, `${terminals.get(name)!.trimEnd()}${program === 'claude' ? ' ' : '\n'}${CODE}\n`);
    },
    prints: (text: string) => { const name = latest(); terminals.set(name, `${terminals.get(name)}${text}\n`); },
    ends: (code: number) => { const name = latest(); terminals.set(name, `${terminals.get(name)}\nSign-in ended (${code}).\n`); },
    run: (program: SignInProgram, place = HERE) => signIns.state(program, place).run,
  };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('a sign-in without a window', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  describe.each(SIGN_IN_PROGRAMS)('%s', (program) => {
    it('ends well, and the waiting messages are woken', async () => {
      const t = setUp();
      expect(await t.signIns.open(program, HERE, null)).toEqual({ way: 'browser', run: { state: 'open', offline: false, page: null, codeSent: false } });
      t.prints(PRINTS[program]);
      await pass(20_000);
      expect(t.run(program)).toEqual({ state: 'open', offline: false, page: null, codeSent: false });
      expect(t.facts.screen).toBe(true);
      t.ends(0);
      await pass(1_000);
      expect(t.run(program)?.state).toBe('ended');
      expect(t.events).toEqual([`open ${program}`, 'ended', 'close reauth-hidden-1']);
      await pass(30_000);
      expect(t.run(program)?.state).toBe('ended');
      await pass(120_000);
      expect(t.run(program)).toBeNull();
    });

    it('is refused, and a second try opens the page again', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      t.prints(PRINTS[program]);
      t.ends(1);
      await pass(1_000);
      expect(t.run(program)?.state).toBe('failed');
      expect(t.events).not.toContain('ended');
      await t.signIns.open(program, HERE, null);
      expect(t.run(program)?.state).toBe('open');
      expect(t.events.filter((event) => event.startsWith('open'))).toHaveLength(2);
    });

    it('starts the program again for a page that was closed, and ends the first one before that', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      t.prints(PRINTS[program]);
      await pass(2_000);
      const again = t.signIns.again(program, HERE, null);
      await pass(3_500);
      expect((await again as SignInState).run?.state).toBe('open');
      expect(t.events).toEqual([`open ${program}`, 'ctrl-c reauth-hidden-1', 'close reauth-hidden-1', `open ${program}`]);
    });

    it('asks something: two reads in a row, and the run goes on', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      t.prints(`${PRINTS[program]}\nChoose an organization:`);
      await pass(1_000);
      expect(t.run(program)?.state).toBe('open');
      await pass(1_000);
      expect(t.run(program)?.state).toBe('asks');
      expect(await t.signIns.showWindow(program, HERE)).toEqual({ sessionName: 'reauth-hidden-1', cookie: 'cookie of reauth-hidden-1' });
      t.ends(0);
      await pass(1_000);
      expect(t.run(program)?.state).toBe('ended');
    });

    it('may ask something when no address comes within 15 s', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      await pass(14_000);
      expect(t.run(program)?.state).toBe('open');
      await pass(2_000);
      expect(t.run(program)?.state).toBe('asks');
      t.prints(PRINTS[program]);
      await pass(1_000);
      expect(t.run(program)?.state).toBe('open');
    });

    it('says that there is no network, and that it is back, without ending the run', async () => {
      const t = setUp();
      t.facts.online = false;
      await t.signIns.open(program, HERE, null);
      t.prints(PRINTS[program]);
      await pass(1_000);
      expect(t.run(program)).toMatchObject({ state: 'open', offline: true });
      t.facts.online = true;
      await pass(11_000);
      expect(t.run(program)).toMatchObject({ state: 'open', offline: false });
    });

    it('stops waiting after ten minutes and leaves no program', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      t.prints(PRINTS[program]);
      await pass(10 * 60_000 + 5_000);
      expect(t.run(program)?.state).toBe('timed-out');
      expect(t.events.slice(1)).toEqual(['ctrl-c reauth-hidden-1', 'close reauth-hidden-1']);
    });

    it('fails when its terminal disappears', async () => {
      const t = setUp();
      await t.signIns.open(program, HERE, null);
      t.terminals.clear();
      await pass(1_000);
      expect(t.run(program)?.state).toBe('failed');
    });
  });

  it('counts a good end without a sign-in as failed after 30 s', async () => {
    const t = setUp();
    t.facts.signedIn = false;
    await t.signIns.open('claude', HERE, null);
    t.ends(0);
    await pass(30_000);
    expect(t.run('claude')?.state).toBe('ended');
    await pass(2_000);
    expect(t.run('claude')?.state).toBe('failed');
  });

  it('does not take a failed read for the end', async () => {
    let broken = true;
    const t = setUp({ readTerminal: async () => { if (broken) throw new Error('tmux timed out'); return `Sign-in started.\n${PRINTS.claude}`; } });
    await t.signIns.open('claude', HERE, null);
    await pass(5_000);
    expect(t.run('claude')?.state).toBe('open');
    broken = false;
    await pass(20_000);
    expect(t.run('claude')?.state).toBe('open');
  });

  it('reads only what stands below the first line of the run', async () => {
    const t = setUp();
    await t.signIns.open('claude', HERE, null);
    t.terminals.set('reauth-hidden-1', `$ ( sh -c 'printf "Sign-in started.\\n"; claude' ) ; exit\nSign-in started.\n${PRINTS.claude}`);
    await pass(5_000);
    expect(t.run('claude')?.state).toBe('open');
  });

  it('Ctrl+C comes before the close, and the close waits for the end', async () => {
    const t = setUp();
    await t.signIns.open('agy', HERE, null);
    const stopped = t.signIns.stop('agy');
    await pass(1_000);
    expect(t.events.slice(1)).toEqual(['ctrl-c reauth-hidden-1']);
    t.ends(130);
    await pass(200);
    await stopped;
    expect(t.events.slice(1)).toEqual(['ctrl-c reauth-hidden-1', 'close reauth-hidden-1']);
    expect(t.run('agy')).toBeNull();
  });

  it('starts one program for two clicks, and one for each account', async () => {
    const t = setUp();
    await Promise.all([t.signIns.open('claude', HERE, null), t.signIns.open('claude', HERE, 'conv'), t.signIns.open('codex', HERE, null)]);
    expect(t.events).toEqual(['open claude', 'open codex']);
  });

  it('a run ends with its conversation, but may finish when the message moved on', async () => {
    const t = setUp();
    await t.signIns.open('claude', HERE, 'conv');
    t.prints(PRINTS.claude);
    await pass(60_000);
    expect(t.run('claude')?.state).toBe('open');
    t.conversations.set('conv', 'codex openai');
    await pass(5_000);
    expect(t.run('claude')).toBeNull();
    expect(t.events.slice(1)).toEqual(['ctrl-c reauth-hidden-1', 'close reauth-hidden-1']);

    await t.signIns.open('codex', HERE, 'conv');
    t.conversations.delete('conv');
    await pass(5_000);
    expect(t.run('codex')).toBeNull();
    expect(t.terminals.size).toBe(0);
  });

  it('another account ends what Help opened, and the question ends what the conversation opened', async () => {
    const t = setUp();
    await t.signIns.open('codex', HERE, null);
    await t.signIns.open('claude', HERE, 'conv');
    const chosen = t.signIns.accountChosen('claude');
    await pass(3_500);
    await chosen;
    expect([t.run('codex'), t.run('claude')?.state]).toEqual([null, 'open']);
    const asked = t.signIns.accountChosen(null, 'conv');
    await pass(3_500);
    await asked;
    expect(t.run('claude')).toBeNull();
    expect(t.terminals.size).toBe(0);
  });

  it('keeps a run that somebody else wants too', async () => {
    const t = setUp();
    await t.signIns.open('claude', HERE, null);
    await t.signIns.open('claude', HERE, 'conv');
    await t.signIns.accountChosen(null, 'conv');
    expect(t.run('claude')?.state).toBe('open');
  });

  describe('without a screen', () => {
    it('shows the page and the code of Codex, and nothing else', async () => {
      const t = setUp();
      await t.signIns.open('codex', AWAY, null);
      expect(t.events).toEqual(['open headless codex']);
      await pass(1_000);
      expect(t.run('codex', AWAY)?.page).toBeNull();
      t.prints(DEVICE);
      await pass(20_000);
      expect(t.run('codex', AWAY)).toEqual({ state: 'open', offline: false, page: { address: 'https://auth.openai.com/codex/device', code: 'AB12-CD345' }, codeSent: false });
    });

    it('shows no address of another host', async () => {
      const t = setUp();
      await t.signIns.open('codex', AWAY, null);
      t.prints(DEVICE.replace('auth.openai.com', 'auth.openai.com.example.org'));
      await pass(5_000);
      expect(t.run('codex', AWAY)?.page).toBeNull();
    });

    describe.each(['claude', 'agy'] as const)('%s wants the code from the page', (program) => {
      const opened = async (overrides: Partial<SignInDeps> = {}) => {
        const t = setUp(overrides);
        await t.signIns.open(program, AWAY, null);
        t.prints(PASTE[program]);
        await pass(1_000);
        return t;
      };

      it('shows the page without a code and opens none here, and a good code ends well', async () => {
        const t = setUp();
        expect(await t.signIns.open(program, AWAY, null)).toEqual({ way: 'paste', run: { state: 'open', offline: false, page: null, codeSent: false } });
        expect([t.events, t.facts.screen]).toEqual([[`open headless ${program}`], false]);
        t.prints(PASTE[program]);
        await pass(60_000);
        expect(t.run(program, AWAY)).toEqual({ state: 'open', offline: false, page: { address: ADDRESS[program], code: null }, codeSent: false });
        expect(await t.signIns.giveCode(program, AWAY, CODE)).toEqual({ way: 'paste', run: { state: 'open', offline: false, page: null, codeSent: true } });
        expect(t.typed).toEqual([['reauth-hidden-1', CODE]]);
        t.echoes(program);
        if (program === 'claude') t.prints('Finishing sign-in…');
        await pass(20_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'open', page: null, codeSent: true });
        t.ends(0);
        await pass(1_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'ended', codeSent: true });
        expect(t.events.slice(1)).toEqual(['ended', 'close reauth-hidden-1']);
      });

      it('fails for a wrong code, and a new start wants a new one', async () => {
        const t = await opened();
        await t.signIns.giveCode(program, AWAY, CODE);
        t.echoes(program);
        t.prints("Couldn't log in: That code wasn't accepted.");
        t.ends(1);
        await pass(1_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'failed', page: null, codeSent: true });
        await t.signIns.again(program, AWAY, null);
        t.prints(PASTE[program]);
        await pass(1_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'open', page: { address: ADDRESS[program] }, codeSent: false });
      });

      it('fails when it wants a second code, and ends the program', async () => {
        const t = await opened();
        await t.signIns.giveCode(program, AWAY, CODE);
        t.echoes(program);
        t.prints(`That doesn't look like the full code.\n${PASTE[program].split('\n').at(-1)}`);
        await pass(5_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'failed', page: null, codeSent: true });
        expect(t.events.slice(1)).toEqual(['ctrl-c reauth-hidden-1', 'close reauth-hidden-1']);
        expect(t.terminals.size).toBe(0);
      });

      it.each([['with', true], ['without', false]])('takes a question after the code for one, %s the code on the screen', async (_, echo) => {
        const t = await opened();
        await t.signIns.giveCode(program, AWAY, CODE);
        if (echo) t.echoes(program);
        await pass(5_000);
        expect(t.run(program, AWAY)?.state).toBe('open');
        t.prints('Choose an organization:');
        await pass(2_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'asks', page: null, codeSent: true });
        expect(await t.signIns.showWindow(program, AWAY)).toEqual({ sessionName: 'reauth-hidden-1', cookie: 'cookie of reauth-hidden-1' });
      });

      it('counts a good end without a sign-in as a code that did not work', async () => {
        const t = await opened();
        t.facts.signedIn = false;
        await t.signIns.giveCode(program, AWAY, CODE);
        t.ends(0);
        await pass(32_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'failed', codeSent: true });
      });

      it('takes one code, and only while it wants one', async () => {
        const t = setUp();
        const refused = { refused: 'no-code-wanted' };
        expect(await t.signIns.giveCode(program, AWAY, CODE)).toEqual(refused);
        await t.signIns.open(program, AWAY, null);
        expect(await t.signIns.giveCode(program, AWAY, CODE)).toEqual(refused);
        t.prints(PASTE[program]);
        await pass(1_000);
        expect(await t.signIns.giveCode(program, HERE, CODE)).toEqual(refused);
        const both = await Promise.all([t.signIns.giveCode(program, AWAY, CODE), t.signIns.giveCode(program, AWAY, 'another')]);
        expect(both[1]).toEqual(refused);
        expect(t.typed).toEqual([['reauth-hidden-1', CODE]]);
      });

      it('fails when the code cannot be typed, and says nothing of it', async () => {
        const t = await opened({ typeCode: async (_, code) => { throw new Error(`no ${code}`); } });
        expect(await t.signIns.giveCode(program, AWAY, CODE)).toMatchObject({ run: { state: 'failed', page: null, codeSent: true } });
        await pass(4_000);
        expect(t.terminals.size).toBe(0);
        expect(t.events.slice(1)).toEqual(['warn [sign-in] a code could not be handed to the program', 'ctrl-c reauth-hidden-1', 'close reauth-hidden-1']);
      });

      it('may ask something when its prompt has new words, and shows no address of another host', async () => {
        const t = setUp();
        await t.signIns.open(program, AWAY, null);
        t.prints(ADDRESS[program]);
        await pass(16_000);
        expect(t.run(program, AWAY)).toMatchObject({ state: 'asks', page: null });

        const other = setUp();
        await other.signIns.open(program, AWAY, null);
        other.prints(PASTE[program].replace(new URL(ADDRESS[program]).host, 'example.org'));
        await pass(1_000);
        expect(other.run(program, AWAY)?.page).toBeNull();
      });

      it('keeps its window only without a screen when a code does not reach it', async () => {
        const t = setUp({ windowWithoutScreen: new Set([`${program} linux`]) });
        expect(await t.signIns.open(program, AWAY, null)).toEqual({ way: 'window', run: null });
        expect(await t.signIns.showWindow(program, AWAY)).toEqual({ sessionName: 'reauth-window', cookie: 'cookie of the window' });
        expect(t.events).toEqual([]);
        expect(t.signIns.state(program, HERE).way).toBe('browser');
      });
    });

    it('ends the run of the other way first', async () => {
      const t = setUp();
      await t.signIns.open('codex', HERE, null);
      expect(t.run('codex', AWAY)).toBeNull();
      const opened = t.signIns.open('codex', AWAY, null);
      await pass(3_500);
      await opened;
      expect(t.events).toEqual(['open codex', 'ctrl-c reauth-hidden-1', 'close reauth-hidden-1', 'open headless codex']);
    });
  });

  it('the text of agy reaches no log and no answer', async () => {
    const secret = 'Welcome, someone@example.org (Workspace plan)';
    const t = setUp({ closeTerminal: async () => { throw new Error(secret); } });
    const logs = (['log', 'warn', 'error', 'info'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await t.signIns.open('agy', HERE, null);
    t.prints(`${PRINTS.agy}\n${secret}`);
    await pass(3_000);
    const answers = [t.signIns.state('agy', HERE)];
    t.ends(1);
    await pass(2_000);
    answers.push(t.signIns.state('agy', HERE));
    expect(JSON.stringify([answers, t.events, logs.flatMap((log) => log.mock.calls)])).not.toMatch(/example\.org|Workspace plan/);
    expect(answers.map(({ run }) => run?.state)).toEqual(['asks', 'failed']);
    vi.restoreAllMocks();
  });

  it('refuses when the program is not installed', async () => {
    const t = setUp({ command: async () => ({ error: 'claude is not installed' }) });
    expect(await t.signIns.open('claude', HERE, null)).toEqual({ refused: 'not-installed' });
    expect(t.run('claude')).toBeNull();
  });

  it('closes what an earlier process left', async () => {
    const t = setUp();
    t.terminals.set('reauth-hidden-old', 'Sign-in started.');
    const swept = t.signIns.sweep();
    await pass(3_500);
    await swept;
    expect(t.events).toEqual(['ctrl-c reauth-hidden-old', 'close reauth-hidden-old']);
  });
});

describe('the command', () => {
  it('signs in to Claude with a plan, and never with a key', async () => {
    for (const program of SIGN_IN_PROGRAMS) for (const headless of [true, false]) {
      const built = await signInCommandOf(program, { headless }, { resolve: async (binary) => `/opt/${binary}`, platform: 'darwin' });
      if ('error' in built) throw new Error(built.error);
      if (program === 'claude') expect(built.command).toBe("'/opt/claude' auth login --claudeai");
      expect(built.command).not.toMatch(/--console|api[-_]?key/i);
    }
  });
});

describe('in a real tmux', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sign-in-tmux-'));
    vi.stubEnv('OVERDECK_HOME', home);
    ownTestHome(home);
  });
  afterEach(() => {
    vi.useRealTimers();
    removeTestHome(home);
    vi.unstubAllEnvs();
  });

  it.each(['stop', 'the end of the server', 'ten minutes'])('%s leaves no program that ignores the end of its terminal', async (end) => {
    const program = join(home, 'agy');
    writeFileSync(program, `#!/bin/sh\ntrap '' HUP\necho 'https://accounts.google.com/o/oauth2/auth?${'a'.repeat(400)}'\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
    const processes = () => execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf-8' }).split('\n').filter((line) => line.includes(`${program} login`) && !line.includes('sh -c'));
    const { signIns } = setUp({
      command: async () => ({ command: `${program} login` }),
      openTerminal: async (command) => {
        await openDashboardTerminal({ name: 'reauth-hidden-real', cwd: home, command, env: {} });
        return { sessionName: 'reauth-hidden-real' };
      },
      readTerminal: readDashboardTerminal, interruptTerminal: interruptDashboardTerminal, closeTerminal: closeDashboardTerminal,
    });
    await signIns.open('agy', HERE, null);
    await eventually(async () => expect(await readDashboardTerminal('reauth-hidden-real')).toContain('a'.repeat(400)));
    expect(processes()).toHaveLength(1);
    if (end === 'stop') await signIns.stop('agy');
    else if (end === 'the end of the server') await signIns.stopAll();
    else vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 60_000 });
    await eventually(() => expect(processes()).toEqual([]), { advanceFakeTimers: false });
    expect(await readDashboardTerminal('reauth-hidden-real')).toBeNull();
  });

  describe.each([
    ['claude', 'Paste code here if prompted > ', 'https://claude.ai/oauth/authorize?z=1'],
    ['agy', 'Paste the authorization code (or full callback URL) and press enter:\n', 'https://accounts.google.com/o/oauth2/auth?a=1'],
  ] as const)('the code for %s', (program, prompt, address) => {
    const code = `made-up-${'x'.repeat(400)}#state`;

    /** A `tmux` in front of the real one: it notes its arguments, and can fail at one command. */
    function noteTmux(failAt: string | null): string {
      const real = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf-8' }).trim();
      const bin = join(home, 'bin');
      const noted = join(home, 'tmux-arguments');
      mkdirSync(bin);
      writeFileSync(noted, '');
      writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${noted}'\n${failAt ? `case " $* " in *" ${failAt} "*) echo 'refused' >&2; exit 1;; esac\n` : ''}exec '${real}' "$@"\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      return noted;
    }

    /** It wants a code, and compares only its SHA-256, so its file does not hold the code. */
    function standIn(): string {
      const path = join(home, program);
      const wanted = createHash('sha256').update(code).digest('hex');
      writeFileSync(path, `#!/bin/sh\necho '${address}'\nprintf '${prompt}'\nread -r given\ngot=$(printf '%s' "$given" | sha256sum | cut -d' ' -f1)\n[ "$got" = ${wanted} ] && exit 0\nexit 1\n`, { mode: 0o755 });
      return path;
    }

    const filesOf = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf-8' }).map((name) => join(folder, name)).filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
    const buffers = (): string => execFileSync('tmux', ['-L', getManagedTmuxSocketName(), 'list-buffers', '-F', '#{buffer_name} #{buffer_sample}'], { encoding: 'utf-8' });

    it.each([['arrives', null, 'ended'], ['cannot be pasted', 'paste-buffer', 'failed']] as const)('%s, and nothing else gets it', async (_, failAt, end) => {
      const noted = noteTmux(failAt);
      const logs = (['log', 'warn', 'error', 'info'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
      const warnings: string[] = [];
      const path = standIn();
      const { signIns } = setUp({
        command: async () => ({ command: `${path} login` }),
        openTerminal: async (command) => {
          await openDashboardTerminal({ name: 'reauth-hidden-real', cwd: home, command, env: {} });
          return { sessionName: 'reauth-hidden-real' };
        },
        typeCode: typeSecretIntoDashboardTerminal,
        readTerminal: readDashboardTerminal, interruptTerminal: interruptDashboardTerminal, closeTerminal: closeDashboardTerminal,
        warn: (message) => { warnings.push(message); },
      });
      await signIns.open(program, AWAY, null);
      await eventually(() => expect(signIns.state(program, AWAY).run?.page).toEqual({ address, code: null }));
      const answer = await signIns.giveCode(program, AWAY, code);
      await eventually(() => expect(signIns.state(program, AWAY).run).toMatchObject({ state: end, codeSent: true }));
      const left = buffers();
      await signIns.stopAll();
      const args = readFileSync(noted, 'utf-8');
      expect(args).toContain('load-buffer');
      expect(left).toBe('');
      expect(JSON.stringify([args, answer, warnings, logs.flatMap((log) => log.mock.calls)])).not.toContain('made-up');
      expect(filesOf(home).filter((file) => readFileSync(file).includes('made-up'))).toEqual([]);
      expect(await readDashboardTerminal('reauth-hidden-real')).toBeNull();
      vi.restoreAllMocks();
    });
  });
});
