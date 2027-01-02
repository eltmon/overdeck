/**
 * Stand-ins for the three programs behind a Claude, ChatGPT and Google account (PAN-8316), in a fake home
 * folder. Each says that nobody is signed in until its own sign-in command ran, and then works like the
 * real one: Claude Code and Codex take bracketed pastes in a terminal and write a transcript, `agy acp`
 * speaks ACP on stdin and stdout. Each message goes to a log, so a test can count what arrived where.
 *
 * Codex needs `codex: { transport: tui }` in config.yaml, and CLIProxy, which a test home never gets by
 * itself: `prepareHomeForCodex` gives it both. No real account, program or network takes part.
 *
 * A sign-in (PAN-8317) prints the lines of docs/SIGN-IN-PROGRAMS.md, notes the page that the real program would
 * open, and waits for the word of the test. The one of agy outlives its terminal, like the real one.
 *
 * Without a screen Claude Code and agy read a code (PAN-8447). They show it as a terminal does, and know the right one
 * only by its SHA-256: a test searches these folders for a code that somebody kept.
 *
 * The file manager is a stand-in too (PAN-8318): it writes down what it was asked to open and opens nothing.
 *
 * In the folder of a thing each of them makes what the message asks for (PAN-8319, `stand-in-things.ts`). Claude Code
 * also waits while the test holds it, asks a question when the message has the word "ask", and fails once on "fail". The
 * test can have it end its turns without the Stop hook, as when the dashboard does not hear that hook (PAN-8540).
 * After the answer it makes what that message asked for. With `--resume` it goes on in the same transcript (PAN-8320).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '@playwright/test';
import { EFFORT_LEVELS } from '../../../../../packages/contracts/src/effort.js';
import { MANAGED_TOOLS } from '../../../../lib/managed-tools/pins.js';
import { writeFailureRecord, type FailureRecordSources } from './failure-record.js';
import type { IsolatedDashboard } from './isolated-dashboard.js';
import { makeThingSource } from './stand-in-things.js';
import { claudeProjectsRoot } from '../../../../lib/runtimes/storage/claude-code.js';

export type StandIn = 'claude' | 'codex' | 'agy';
export const STAND_INS: readonly StandIn[] = ['claude', 'codex', 'agy'];

/** The built program for the hooks of Claude Code. */
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../dist/hooks/overdeck-hook.cjs');

/** `overdeckHome`: the OVERDECK_HOME of the dashboard, before it starts. */
export function prepareHomeForCodex(overdeckHome: string): void {
  writeFileSync(join(overdeckHome, 'config.yaml'), '# a program in a terminal\ncodex:\n  transport: tui\n');
  mkdirSync(join(overdeckHome, 'bin'), { recursive: true });
  // Like the real one, it says its version and ends with exit code 2. It never listens.
  writeFileSync(join(overdeckHome, 'bin/cliproxy'), `#!/bin/sh\necho 'CLIProxyAPI Version: ${MANAGED_TOOLS.cliproxy.version}'\nexit 2\n`, { mode: 0o755 });
}

/**
 * When the spec has failed, writes what the server knew into its output folder, which CI uploads (PAN-8540). Call it
 * before the dashboard stops and before the folder of the test is deleted.
 */
export async function keepFailureRecord(sources: FailureRecordSources, name = 'first-hour'): Promise<void> {
  if (test.info().errors.length === 0) return;
  await writeFailureRecord(test.info().outputPath(name), sources);
}

/** Before the dashboard stops: a launcher outlives the end of its terminal, and the stand-in in it too. */
export async function endConversations(dashboard: IsolatedDashboard): Promise<void> {
  await keepFailureRecord(dashboard);
  const { baseUrl, home } = dashboard;
  const headers = { 'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(), origin: baseUrl };
  const conversations = await (await fetch(`${baseUrl}/api/conversations`)).json() as { name: string }[];
  await Promise.all(conversations.map(({ name }) => fetch(`${baseUrl}/api/conversations/${encodeURIComponent(name)}/stop`, { method: 'POST', headers })));
}

/** What the sign-in of ChatGPT shows without a screen. */
export const CODE_PAGE = { address: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' } as const;

/** The made-up codes that a person brings from the page. Claude Code asks again for one without its part after `#`. */
export const PAGE_CODES = {
  claude: { right: 'standin-claude-right-4417#state-20', wrong: 'standin-claude-wrong-9032#state-21', cut: 'standin-claude-cut-5108' },
  agy: { right: '4/standin-google-right-4417', wrong: '4/standin-google-wrong-9032' },
} as const;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
/** What the two say to a code. */
const CODE_ANSWERS = {
  claude: { right: sha256(PAGE_CODES.claude.right), whole: '#', takes: 'Finishing sign-in…', wrong: "Couldn't log in: That code wasn't accepted. Run `claude auth login` to try again." },
  agy: { right: sha256(PAGE_CODES.agy.right), whole: '', takes: '', wrong: 'Error: token exchange failed: invalid_grant' },
} as const;

const base64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Its token has lapsed, as some hours after the last use. Claude Code renews it, so this is a sign-in. */
const CLAUDE_SIGN_IN = JSON.stringify({ claudeAiOauth: { accessToken: 'none', refreshToken: 'none', expiresAt: 1, subscriptionType: 'pro' } });
/** What `codex login` leaves behind: a token that nobody signed, for an account that does not exist. */
const codexSignIn = (): string => JSON.stringify({
  last_refresh: new Date().toISOString(),
  tokens: { access_token: [base64({ alg: 'none' }), base64({ exp: 4_102_444_800 }), 'none'].join('.'), refresh_token: 'none' },
});

const CLAUDE_LINES = ['Opening browser to sign in…', "If the browser didn't open, visit:", '', 'https://claude.ai/oauth/authorize?code=true', '', 'Paste code here if prompted > '];

/** What a sign-in prints with a screen and without one, the page it is for, and what it says to a refusal. */
const SIGN_IN_LINES: Record<StandIn, { arg: string; screen: string[]; noScreen: string[]; refused: string }> = {
  claude: {
    arg: 'auth login --claudeai',
    screen: CLAUDE_LINES,
    noScreen: CLAUDE_LINES,
    refused: "Couldn't log in: No authorization code received",
  },
  codex: {
    arg: 'login',
    screen: [
      'Starting local login server on http://localhost:1455.', 'If your browser did not open, navigate to this URL to authenticate:', '',
      'https://auth.openai.com/oauth/authorize?state=none', '', 'On a remote or headless machine? Use `codex login --device-auth` instead.',
    ],
    noScreen: [
      'Welcome to Codex [v0.180.0]', "OpenAI's command-line coding agent", '',
      'Follow these steps to sign in with ChatGPT using device code authorization:', '',
      '1. Open this link in your browser and sign in to your account', `   ${CODE_PAGE.address}`, '',
      '2. Enter this one-time code (expires in 15 minutes)', `   ${CODE_PAGE.code}`, '',
      'Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.',
    ],
    refused: 'Error logging in: Sign-in failed: access_denied',
  },
  agy: {
    arg: 'login',
    screen: [
      'Opening your browser to sign in with Google...', "If the browser doesn't open automatically, visit:", '',
      'https://accounts.google.com/o/oauth2/auth?state=none', '', 'Waiting for sign-in to complete...',
    ],
    noScreen: ['Open this URL in a browser to sign in with Google:', '', 'https://accounts.google.com/o/oauth2/auth?state=none', '', 'Paste the authorization code (or full callback URL) and press enter:', ''],
    refused: 'Error: sign-in was denied in the browser (access_denied)',
  },
};

/** The sign-in of a stand-in, until the test says how it goes on. */
const signInSource = (program: StandIn, word: string): string => `
const signIn = () => {
  const LINES = ${JSON.stringify(SIGN_IN_LINES[program])};
  const noScreen = !process.env.DISPLAY || args.includes('--device-auth') || args.includes('--no-browser');
  ${program === 'agy' ? "process.on('SIGHUP', () => {}).on('SIGINT', () => process.exit(1));" : ''}
  process.stdout.write(LINES[noScreen ? 'noScreen' : 'screen'].join('\\n'));
  log('sign-ins', noScreen ? 'no page' : 'a page');
  let asksAfterCode = false;
  const ask = () => {
    process.stdout.write('\\nWhich of your two plans do you want to use? ');
    process.stdin.once('data', (answer) => { log('answers', String(answer).trim()); signedInNow(); });
  };
  const CODES = ${program === 'codex' ? 'null' : JSON.stringify(CODE_ANSWERS[program])};
  const readCode = () => process.stdin.once('data', (typed) => {
    const code = String(typed).trim();
    log('code-readers', String(process.pid));
    if (!code.includes(CODES.whole)) {
      process.stdout.write("That doesn't look like the full code. Copy all of it.\\n" + LINES.noScreen.at(-1));
      return readCode();
    }
    if (CODES.takes) console.log(CODES.takes);
    if (require('node:crypto').createHash('sha256').update(code).digest('hex') !== CODES.right) { console.log(CODES.wrong); process.exit(1); }
    if (asksAfterCode) ask(); else signedInNow();
  });
  if (noScreen && CODES) readCode();
  setInterval(() => {
    let word;
    try { word = fs.readFileSync(${JSON.stringify(word)}, 'utf8'); } catch { return; }
    fs.rmSync(${JSON.stringify(word)});
    if (word === 'works') signedInNow();
    if (word === 'refused') { console.log('\\n' + LINES.refused); process.exit(1); }
    if (word === 'asks') ask();
    if (word === 'asks after the code') asksAfterCode = true;
  }, 100);
};`;

/** An input line that shows what it holds. Like the real programs, only an Enter that comes alone sends the text. */
const INPUT_LINE = `
const inputLine = (send) => {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdout.write('\\x1b[?2004h');
  let input = '', buffer = '';
  const draw = () => process.stdout.write('\\r\\n' + '\\u2500'.repeat(40) + '\\r\\n' + PROMPT + ' ' + input.replace(/\\n/g, '\\r\\n  '));
  draw();
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.lastIndexOf('\\x1b[200~') > buffer.lastIndexOf('\\x1b[201~')) return; // the paste goes on
    const keys = buffer.replace(/\\x1b\\[[0-9;?]*[@-~]/g, '');
    buffer = '';
    if (keys === '\\r') {
      const text = input.trim();
      input = '';
      if (text) send(text);
    } else {
      for (const key of keys.replace(/\\r\\n?/g, '\\n')) {
        if (key === '\\x7f') input = input.slice(0, -1);
        else if (key === '\\n' || key >= ' ') input += key;
      }
    }
    draw();
  });
  setTimeout(() => process.exit(0), 10 * 60_000);
};`;

const claude = (home: string, hold: string, unheard: string): string => `
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'login') { signIn(); return; }
if (args[0] === 'auth') {
  const loggedIn = signedIn();
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}
// Overdeck asks for a better title this way. None comes.
if (args.includes('-p') || args.includes('--print')) process.exit(1);
log('starts', args.join(' '));
const id = args[Math.max(args.indexOf('--session-id'), args.indexOf('--resume')) + 1];
const file = path.join(${JSON.stringify(claudeProjectsRoot(home))}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
// No row of a resumed transcript has the id of an older one.
let count = Date.now();
const write = (type, message, more) => fs.appendFileSync(file, JSON.stringify({
  ...more, type, message, sessionId: id, cwd: process.cwd(), uuid: type + ++count, timestamp: new Date().toISOString(),
}) + '\\n');
const PROMPT = '\\u276f';
const say = (stop_reason, content, more) => write('assistant', { role: 'assistant', id: 'm' + count, model: 'claude-opus-5-6', stop_reason, content }, more);
/** Like the real one, it tells Overdeck that a turn has ended. Nothing of the shell of the test run goes along. */
const turnEnds = () => {
  if (fs.existsSync(${JSON.stringify(unheard)})) return;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|OVERDECK_(SESSION_TYPE|ISSUE_ID|AGENT_STARTED_BY)$)/.test(name)));
  require('node:child_process').spawn(process.execPath, [${JSON.stringify(HOOK)}, 'Stop'], { env, stdio: ['pipe', 'ignore', 'ignore'] })
    .stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: file, cwd: process.cwd() }));
};
// No answer of a model comes sooner. A hook tells whole seconds, so Overdeck takes an activity event for older than the
// end of a turn only when that end is in a later second. With the Stop hook unheard, a shorter turn could count as running.
const TURN_MS = 1500;
let failed = false;
let asked = '', question = '';
inputLine((text) => {
  const began = Date.now();
  log('messages', text);
  if (question) write('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: question, content: 'The person answers in a message' }] });
  question = '';
  write('user', { role: 'user', content: text });
  if (/\\bask\\b/i.test(text)) {
    asked = text;
    question = 'ask' + count;
    const options = [{ label: 'Blue', description: 'Like the day' }, { label: 'Black', description: 'Like the night' }];
    return say('tool_use', [{ type: 'tool_use', id: question, name: 'AskUserQuestion', input: { questions: [{ question: 'Which color has the sky?', header: 'Sky', multiSelect: false, options }] } }]);
  }
  if (/\\bfail/i.test(text) && !failed) {
    failed = true;
    return setTimeout(() => {
      say('stop_sequence', [{ type: 'text', text: 'API Error: 500 the stand-in says no' }], { isApiErrorMessage: true });
      turnEnds();
    }, TURN_MS);
  }
  const call = 'call' + count;
  say('tool_use', [{ type: 'text', text: 'On it.' }, { type: 'tool_use', id: call, name: 'Write', input: { file_path: path.join(process.cwd(), 'index.html'), content: '' } }]);
  const end = () => {
    if (Date.now() - began < TURN_MS || fs.existsSync(${JSON.stringify(hold)})) return setTimeout(end, 100);
    const answer = makeThing(asked || text, process.cwd());
    asked = '';
    write('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: 'Done' }] });
    say('end_turn', [{ type: 'text', text: answer }]);
    turnEnds();
  };
  end();
});`;

const codex = (): string => `
if (args[0] === '--version' || args[0] === '-V') { console.log('codex-cli 0.160.0'); process.exit(0); }
if (args[0] === 'login' && args[1] !== 'status') { signIn(); return; }
if (args[0] === 'login') process.exit(signedIn() ? 0 : 1);
if (args[0] && !args[0].startsWith('-') && args[0] !== 'resume') process.exit(1);
log('starts', args.join(' '));
const id = require('node:crypto').randomUUID(), now = new Date().toISOString();
const folder = path.join(process.env.CODEX_HOME, 'sessions', ...now.slice(0, 10).split('-'));
const file = path.join(folder, 'rollout-' + now.slice(0, 19).replace(/:/g, '-') + '-' + id + '.jsonl');
const write = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\\n');
const PROMPT = '\\u203a';
inputLine((text) => {
  log('messages', text);
  // Like Codex, the file comes with the first message.
  if (!fs.existsSync(file)) {
    fs.mkdirSync(folder, { recursive: true });
    write('session_meta', { id, cwd: process.cwd(), model_provider: 'openai', cli_version: '0.160.0' });
  }
  write('event_msg', { type: 'task_started', turn_id: 't' + Date.now() });
  write('event_msg', { type: 'user_message', message: text });
  const answer = makeThing(text, process.cwd());
  write('event_msg', { type: 'agent_message', message: answer });
  write('event_msg', { type: 'task_complete', last_agent_message: answer });
});`;

const agy = (): string => `
if (args[0] === '--version') { console.log('1.4.0'); process.exit(0); }
if (args[0] === 'login' && args[1] !== '--status') { signIn(); return; }
if (args[0] === 'login') process.exit(signedIn() ? 0 : 1);
if (args[0] !== 'acp') process.exit(1);
log('starts', args.join(' '));
const models = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'];
const chosen = { model: models[0], thought_level: 'high' };
const option = (id, category, values) => ({ id, name: id, category, type: 'select', currentValue: chosen[id], options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [option('model', 'model', models), option('thought_level', 'thought_level', ${JSON.stringify(EFFORT_LEVELS)})];
let folder = '';
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const answers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'agy', version: '1.4.0' }, authMethods: [{ id: 'oauth-personal', name: 'Google' }] }),
  authenticate: () => ({}),
  'session/new': ({ cwd }) => { folder = cwd; return { sessionId: 'stand-in', configOptions: configOptions() }; },
  'session/load': ({ cwd }) => { folder = cwd; return { configOptions: configOptions() }; },
  'session/set_config_option': ({ configId, value }) => { chosen[configId] = value; return { configOptions: configOptions() }; },
  'session/prompt': ({ sessionId, prompt }) => {
    // Overdeck puts its rules before the first message, in a block of their own.
    const message = prompt.map((part) => part.text ?? '').join('').replace(/^<overdeck-context>[^]*<\\/overdeck-context>/, '').trim();
    log('messages', message);
    say({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: makeThing(message, folder) } } } });
    return { stopReason: 'end_turn' };
  },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const answer = answers[method];
  say(answer ? { id, result: answer(params) } : { id, error: { code: -32601, message: 'Method not found' } });
}).on('close', () => process.exit(0));`;

const BODIES: Record<StandIn, (home: string, hold: string, unheard: string) => string> = { claude, codex, agy };

export interface StandInAccounts {
  /** What a dashboard with these programs needs in its environment. */
  env: Record<'HOME' | 'PATH' | 'DISPLAY' | 'WAYLAND_DISPLAY' | 'NODE_OPTIONS' | 'PLAYWRIGHT_BROWSERS_PATH', string>;
  /** Lets the `npm install` that runs, or the next one, end: with the program of `leaveOut` in place, or with an error. */
  endInstall: (how: 'works' | 'fails') => void;
  signIn: (program: StandIn) => void;
  /** Says how the sign-in that runs goes on: the browser finished, a person refused, or the program asks something, now or after the code. */
  say: (program: StandIn, word: 'works' | 'refused' | 'asks' | 'asks after the code') => void;
  /** Each sign-in that was started: whether the real program would have opened a page. */
  signIns: (program: StandIn) => string[];
  /** What a person typed when a sign-in asked something. */
  answers: (program: StandIn) => string[];
  /** The process id of the sign-in that read a code, for each code. */
  codeReaders: (program: StandIn) => string[];
  /** The sign-ins that run on this computer now, by process id. */
  runningSignIns: () => string[];
  /** Whether the providers can be reached, as the dashboard sees it. */
  setOffline: (offline: boolean) => void;
  /** While it is held, Claude Code is in the middle of making something. */
  hold: (held: boolean) => void;
  /** While it is on, Claude Code ends its turns without the Stop hook. */
  endsUnheard: (on: boolean) => void;
  /** The page that the programs write from now on, in place of their own. */
  makes: (html: string) => void;
  /** The messages that reached a program, in order. */
  messages: (program: StandIn) => string[];
  /** How often a program was started to work, and not only asked something. */
  starts: (program: StandIn) => number;
  /** What the file manager was asked to open, in order. */
  opened: () => string[];
}

/** The dashboard looks up the host of a provider to learn whether there is a network. Here a file decides. */
const networkSource = (offline: string): string => `
const dns = require('node:dns/promises'), lookup = dns.lookup;
dns.lookup = async (host, ...rest) => {
  if (!['claude.ai', 'auth.openai.com', 'accounts.google.com'].includes(host)) return lookup(host, ...rest);
  if (require('node:fs').existsSync(${JSON.stringify(offline)})) throw new Error('getaddrinfo ENOTFOUND ' + host);
  return { address: '127.0.0.1', family: 4 };
};
require('node:module').syncBuiltinESMExports();
`;

/**
 * `root`: an empty folder of the test. `leaveOut`: the npm program that Overdeck has to install. `screen: false`:
 * a computer without one. No page is ever opened on the screen of this computer.
 */
export function makeStandInAccounts(root: string, leaveOut?: 'claude' | 'codex', { screen = true }: { screen?: boolean } = {}): StandInAccounts {
  const home = join(root, 'home');
  const bin = join(home, '.local/bin');
  const folder = (program: StandIn) => join(root, program);
  /** Claude Code and Codex keep their sign-in in these files, and Overdeck reads them there. */
  const marker = (program: StandIn) => ({
    claude: join(home, '.claude/.credentials.json'), codex: join(home, '.codex/auth.json'), agy: join(folder('agy'), 'signed-in'),
  })[program];
  const markerText = (program: StandIn) => ({ claude: CLAUDE_SIGN_IN, codex: codexSignIn(), agy: '' })[program];

  const hold = join(root, 'hold');
  const unheard = join(root, 'unheard');
  const givenPage = join(root, 'given-page.html');
  const signInWord = (program: StandIn) => join(folder(program), 'word');

  const source = (program: StandIn): string => `#!${process.execPath}
(() => {
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
const MARKER = ${JSON.stringify(marker(program))};
const signedIn = () => fs.existsSync(MARKER);
const signedInNow = () => { fs.writeFileSync(MARKER, ${JSON.stringify(markerText(program))}); process.exit(0); };
const log = (name, text) => fs.appendFileSync(path.join(${JSON.stringify(folder(program))}, name + '.log'), JSON.stringify(text) + '\\n');
${signInSource(program, signInWord(program))}
${INPUT_LINE}
${makeThingSource(givenPage)}
${BODIES[program](home, hold, unheard)}
})();
`;
  const lines = (program: StandIn, name: string): string[] => {
    try {
      return readFileSync(join(folder(program), `${name}.log`), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string);
    } catch {
      return [];
    }
  };

  mkdirSync(bin, { recursive: true });
  for (const dir of ['.claude', '.codex']) mkdirSync(join(home, dir), { recursive: true });
  for (const program of STAND_INS) {
    mkdirSync(folder(program), { recursive: true });
    writeFileSync(join(program === leaveOut ? folder(program) : bin, program), source(program), { mode: 0o755 });
  }
  // One that does not start counts as not installed, and it hides a real one of this computer.
  if (leaveOut) writeFileSync(join(bin, leaveOut), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // Overdeck takes the npm beside the node that it finds. This one waits for the word of the test.
  const word = join(root, 'npm-word');
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'npm'), `#!/bin/sh
[ "$1" = install ] || exit 1
while [ ! -e '${word}' ]; do sleep 0.2; done
how=$(cat '${word}')
rm '${word}'
[ "$how" = works ] || { echo 'npm error code E500'; echo 'npm error the stand-in says no'; exit 1; }
${leaveOut ? `mv '${join(folder(leaveOut), leaveOut)}' '${join(bin, leaveOut)}'` : ''}
`, { mode: 0o755 });
  // Before the real one on PATH, so no window opens on the screen of this computer.
  const openedLog = join(root, 'opened.log');
  writeFileSync(join(bin, process.platform === 'darwin' ? 'open' : 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openedLog}'\n`, { mode: 0o755 });
  const offlineFile = join(root, 'offline');
  const network = join(root, 'network.cjs');
  writeFileSync(network, networkSource(offlineFile));
  const signInEnds = STAND_INS.map((program) => `/${program} ${SIGN_IN_LINES[program].arg}`);
  return {
    // The server puts the folder of its node in front when PATH lacks it, and real programs can be there.
    env: {
      HOME: home,
      PATH: [bin, process.env.PATH, dirname(process.execPath)].join(delimiter),
      // CI has no screen. This one does not exist, and nothing here looks for it.
      DISPLAY: screen ? ':8317' : '',
      WAYLAND_DISPLAY: '',
      NODE_OPTIONS: `--require="${network}"`,
      // The viewer of this computer. In the empty home folder the first start would download another one (PAN-8319).
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright'),
    },
    endInstall: (how) => writeFileSync(word, how),
    signIn: (program) => writeFileSync(marker(program), markerText(program)),
    say: (program, word) => writeFileSync(signInWord(program), word),
    signIns: (program) => lines(program, 'sign-ins'),
    answers: (program) => lines(program, 'answers'),
    codeReaders: (program) => lines(program, 'code-readers'),
    // The shell around a sign-in holds the same words, but not at the end.
    runningSignIns: () => execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n')
      .filter((line) => line.includes(root) && signInEnds.some((end) => line.replace(/ --(device-auth|no-browser)$/, '').endsWith(end)))
      .map((line) => line.trim().split(' ')[0]!),
    setOffline: (offline) => (offline ? writeFileSync(offlineFile, '') : rmSync(offlineFile, { force: true })),
    hold: (held) => (held ? writeFileSync(hold, '') : rmSync(hold, { force: true })),
    endsUnheard: (on) => (on ? writeFileSync(unheard, '') : rmSync(unheard, { force: true })),
    makes: (html) => writeFileSync(givenPage, html),
    messages: (program) => lines(program, 'messages'),
    starts: (program) => lines(program, 'starts').length,
    opened: () => {
      try {
        return readFileSync(openedLog, 'utf8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}
