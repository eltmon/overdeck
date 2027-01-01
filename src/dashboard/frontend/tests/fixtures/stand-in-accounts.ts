/**
 * Stand-ins for the three programs behind a Claude, ChatGPT and Google account (PAN-8316), in a fake home
 * folder. Each says that nobody is signed in until its own sign-in command ran, and then works like the
 * real one: Claude Code and Codex take bracketed pastes in a terminal and write a transcript, `agy acp`
 * speaks ACP on stdin and stdout. Each message goes to a log, so a test can count what arrived where.
 *
 * Codex needs `codex: { transport: tui }` in config.yaml, and CLIProxy, which a test home never gets by
 * itself: `prepareHomeForCodex` gives it both. No real account, program or network takes part.
 */
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { EFFORT_LEVELS } from '../../../../../packages/contracts/src/effort.js';
import { MANAGED_TOOLS } from '../../../../lib/managed-tools/pins.js';
import type { IsolatedDashboard } from './isolated-dashboard.js';
import { claudeProjectsRoot } from '../../../../lib/runtimes/storage/claude-code.js';

export type StandIn = 'claude' | 'codex' | 'agy';
export const STAND_INS: readonly StandIn[] = ['claude', 'codex', 'agy'];

/** `overdeckHome`: the OVERDECK_HOME of the dashboard, before it starts. */
export function prepareHomeForCodex(overdeckHome: string): void {
  writeFileSync(join(overdeckHome, 'config.yaml'), '# a program in a terminal\ncodex:\n  transport: tui\n');
  mkdirSync(join(overdeckHome, 'bin'), { recursive: true });
  // Like the real one, it says its version and ends with exit code 2. It never listens.
  writeFileSync(join(overdeckHome, 'bin/cliproxy'), `#!/bin/sh\necho 'CLIProxyAPI Version: ${MANAGED_TOOLS.cliproxy.version}'\nexit 2\n`, { mode: 0o755 });
}

/** Before the dashboard stops: a launcher outlives the end of its terminal, and the stand-in in it too. */
export async function endConversations({ baseUrl, home }: IsolatedDashboard): Promise<void> {
  const headers = { 'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(), origin: baseUrl };
  const conversations = await (await fetch(`${baseUrl}/api/conversations`)).json() as { name: string }[];
  await Promise.all(conversations.map(({ name }) => fetch(`${baseUrl}/api/conversations/${encodeURIComponent(name)}/stop`, { method: 'POST', headers })));
}

const base64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Its token has lapsed, as some hours after the last use. Claude Code renews it, so this is a sign-in. */
const CLAUDE_SIGN_IN = JSON.stringify({ claudeAiOauth: { accessToken: 'none', refreshToken: 'none', expiresAt: 1, subscriptionType: 'pro' } });
/** What `codex login` leaves behind: a token that nobody signed, for an account that does not exist. */
const codexSignIn = (): string => JSON.stringify({
  last_refresh: new Date().toISOString(),
  tokens: { access_token: [base64({ alg: 'none' }), base64({ exp: 4_102_444_800 }), 'none'].join('.'), refresh_token: 'none' },
});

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

const claude = (home: string): string => `
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') {
  if (args[1] === 'login') signIn();
  const loggedIn = signedIn();
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}
log('starts', args.join(' '));
const id = args[args.indexOf('--session-id') + 1];
const file = path.join(${JSON.stringify(claudeProjectsRoot(home))}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
let count = 0;
const write = (type, message) => fs.appendFileSync(file, JSON.stringify({
  type, message, sessionId: id, cwd: process.cwd(), uuid: type + ++count, timestamp: new Date().toISOString(),
}) + '\\n');
const PROMPT = '\\u276f';
inputLine((text) => {
  log('messages', text);
  write('user', { role: 'user', content: text });
  write('assistant', { role: 'assistant', id: 'm' + count, model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'On it.' }] });
});`;

const codex = (): string => `
if (args[0] === '--version' || args[0] === '-V') { console.log('codex-cli 0.160.0'); process.exit(0); }
if (args[0] === 'login') { if (args[1] !== 'status') signIn(); process.exit(signedIn() ? 0 : 1); }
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
  write('event_msg', { type: 'agent_message', message: 'On it.' });
  write('event_msg', { type: 'task_complete', last_agent_message: 'On it.' });
});`;

const agy = (): string => `
if (args[0] === '--version') { console.log('1.4.0'); process.exit(0); }
if (args[0] === 'login') { if (args[1] !== '--status') signIn(); process.exit(signedIn() ? 0 : 1); }
if (args[0] !== 'acp') process.exit(1);
log('starts', args.join(' '));
const models = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'];
const chosen = { model: models[0], thought_level: 'high' };
const option = (id, category, values) => ({ id, name: id, category, type: 'select', currentValue: chosen[id], options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [option('model', 'model', models), option('thought_level', 'thought_level', ${JSON.stringify(EFFORT_LEVELS)})];
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const answers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'agy', version: '1.4.0' }, authMethods: [{ id: 'oauth-personal', name: 'Google' }] }),
  authenticate: () => ({}),
  'session/new': () => ({ sessionId: 'stand-in', configOptions: configOptions() }),
  'session/load': () => ({ configOptions: configOptions() }),
  'session/set_config_option': ({ configId, value }) => { chosen[configId] = value; return { configOptions: configOptions() }; },
  'session/prompt': ({ sessionId, prompt }) => {
    // Overdeck puts its rules before the first message, in a block of their own.
    log('messages', prompt.map((part) => part.text ?? '').join('').replace(/^<overdeck-context>[^]*<\\/overdeck-context>/, '').trim());
    say({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On it.' } } } });
    return { stopReason: 'end_turn' };
  },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const answer = answers[method];
  say(answer ? { id, result: answer(params) } : { id, error: { code: -32601, message: 'Method not found' } });
}).on('close', () => process.exit(0));`;

const BODIES: Record<StandIn, (home: string) => string> = { claude, codex, agy };

export interface StandInAccounts {
  /** What a dashboard with these programs needs in its environment. */
  env: { HOME: string; PATH: string };
  /** Lets the `npm install` that runs, or the next one, end: with the program of `leaveOut` in place, or with an error. */
  endInstall: (how: 'works' | 'fails') => void;
  signIn: (program: StandIn) => void;
  /** The messages that reached a program, in order. */
  messages: (program: StandIn) => string[];
  /** How often a program was started to work, and not only asked something. */
  starts: (program: StandIn) => number;
}

/** `root`: an empty folder of the test. `leaveOut`: the npm program that Overdeck has to install. */
export function makeStandInAccounts(root: string, leaveOut?: 'claude' | 'codex'): StandInAccounts {
  const home = join(root, 'home');
  const bin = join(home, '.local/bin');
  const folder = (program: StandIn) => join(root, program);
  /** Claude Code and Codex keep their sign-in in these files, and Overdeck reads them there. */
  const marker = (program: StandIn) => ({
    claude: join(home, '.claude/.credentials.json'), codex: join(home, '.codex/auth.json'), agy: join(folder('agy'), 'signed-in'),
  })[program];
  const markerText = (program: StandIn) => ({ claude: CLAUDE_SIGN_IN, codex: codexSignIn(), agy: '' })[program];

  const source = (program: StandIn): string => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
const MARKER = ${JSON.stringify(marker(program))};
const signedIn = () => fs.existsSync(MARKER);
const signIn = () => { fs.writeFileSync(MARKER, ${JSON.stringify(markerText(program))}); process.exit(0); };
const log = (name, text) => fs.appendFileSync(path.join(${JSON.stringify(folder(program))}, name + '.log'), JSON.stringify(text) + '\\n');
${INPUT_LINE}
${BODIES[program](home)}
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
  return {
    // The server puts the folder of its node in front when PATH lacks it, and real programs can be there.
    env: { HOME: home, PATH: [bin, process.env.PATH, dirname(process.execPath)].join(delimiter) },
    endInstall: (how) => writeFileSync(word, how),
    signIn: (program) => writeFileSync(marker(program), markerText(program)),
    messages: (program) => lines(program, 'messages'),
    starts: (program) => lines(program, 'starts').length,
  };
}
