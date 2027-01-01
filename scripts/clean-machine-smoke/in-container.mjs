/**
 * The part of the clean-machine smoke that runs in the container (PAN-8103); see
 * ../clean-machine-smoke.sh. Node.js built-ins only. The conversation is created before the tools are
 * there and before anyone is signed in, and the dashboard is killed while it waits (PAN-8169).
 * Exit 0: each text arrived once, in order. Exit 1: it did not, or a tool is missing.
 */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { accessSync, constants, createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CASE = process.argv[2];
const HOME = '/tmp/home';
const PORT = 3011;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const TEXT = 'hello from a clean machine';
const SECOND_TEXT = 'and a second message';
/** The fake claude is signed in when this file exists. */
const SIGNED_IN = join(HOME, 'signed-in');
/** Herdr knows an agent by the name of its program, so the prompt has the name too. */
const PROMPT_SCRIPT = join(HOME, 'fake-prompt', 'claude');
const PROJECTS = join(HOME, '.claude', 'projects');
const CLAUDE_LOG = '/logs/claude.log';
const SERVER_LOG = '/logs/dashboard.log';
const PATH = ['/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
/** What a login session of a new user has, and nothing else. */
const ENV = { HOME, PATH, USER: 'newuser', LOGNAME: 'newuser', SHELL: '/bin/bash', LANG: 'C.UTF-8', TERM: 'xterm-256color', OVERDECK_TELEMETRY: '0' };
/** Below the 15 minutes of the CI job, so a failure still prints its logs. */
const DEADLINE = Date.now() + 10 * 60_000;

const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

/** npx does not say that an install script failed; only the log of npm does. */
function failedInstallScripts() {
  const folder = join(HOME, '.npm', '_logs');
  let files;
  try { files = readdirSync(folder); } catch { return []; }
  return files.flatMap((file) => read(join(folder, file)).split('\n')).filter((line) => /info run .*\{ code: [^0]/.test(line));
}

function fail(message) {
  console.error(`::error::clean-machine ${CASE}: ${message}`);
  for (const line of failedInstallScripts()) console.error(`npm: an install script failed: ${line}`);
  console.error(`--- dashboard log (end) ---\n${read(SERVER_LOG).split('\n').slice(-120).join('\n')}`);
  console.error(`--- fake claude log ---\n${read(CLAUDE_LOG)}`);
  process.exit(1);
}

const onPath = (tool) => PATH.split(delimiter).map((dir) => join(dir, tool)).find((path) => {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
});

/** `check` answers undefined until the thing has happened. */
async function until(what, check) {
  const started = Date.now();
  while (Date.now() < DEADLINE) {
    const value = await check();
    if (value !== undefined) {
      console.log(`✓ ${what} (${Math.round((Date.now() - started) / 1000)} s)`);
      return value;
    }
    await sleep(1_000);
  }
  return fail(`timed out: ${what}`);
}

async function api(method, path, body) {
  const response = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-overdeck-internal-token': read(join(HOME, '.overdeck', 'internal-token')).trim(),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

/**
 * Like Claude Code, it says whether somebody is signed in, runs the SessionStart hooks that the user's
 * settings.json names, and then reads its prompt. It has only the PATH that Overdeck gave the agent, so
 * Node.js must come from there.
 */
const FAKE_CLAUDE = `#!/bin/bash
case "$1" in
  --version|-v) echo "2.1.358 (Claude Code)"; exit 0 ;;
  auth) if [ -e ${SIGNED_IN} ]; then echo '{"loggedIn": true}'; exit 0; else echo '{"loggedIn": false}'; exit 1; fi ;;
esac
[ -t 0 ] || exit 1 # for example the daily update
exec 2>>${CLAUDE_LOG}
for tool in node git; do echo "tool $tool $(command -v "$tool") $("$tool" --version)" >> ${CLAUDE_LOG}; done
id=""
while [ $# -gt 0 ]; do
  if [ "$1" = --session-id ]; then id="$2"; fi
  shift
done
input="{\\"session_id\\":\\"$id\\",\\"source\\":\\"startup\\",\\"cwd\\":\\"$PWD\\",\\"hook_event_name\\":\\"SessionStart\\"}"
node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).hooks.SessionStart.flatMap((group) => group.hooks.map((hook) => hook.command)).join("\\n")' "$HOME/.claude/settings.json" | while IFS= read -r hook; do
  echo "hook $hook" >> ${CLAUDE_LOG}
  printf '%s' "$input" | bash -c "$hook" > /dev/null
done
node ${PROMPT_SCRIPT} "$id"
`;

/** The prompt: Enter after the end of a paste sends the text, and each sent text is a row of the transcript. */
const FAKE_PROMPT = String.raw`
const fs = require('node:fs'), { join } = require('node:path');
const id = process.argv[2];
const folder = join('${PROJECTS}', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(folder, { recursive: true });
let count = 0;
const write = (type, message) => fs.appendFileSync(join(folder, id + '.jsonl'), JSON.stringify({
  type, message, sessionId: id, cwd: process.cwd(), uuid: type + ++count, timestamp: new Date().toISOString(),
}) + '\n');
const prompt = () => process.stdout.write('\r\n\u276f ');
process.stdin.setRawMode(true);
process.stdout.write('\x1b[?2004h');
prompt();
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (buffer.lastIndexOf('\x1b[200~') > buffer.lastIndexOf('\x1b[201~') || !/[\r\n]$/.test(buffer)) return;
  const text = buffer.replace(/\x1b\[20[01]~/g, '').replace(/\r\n?/g, '\n').trim();
  buffer = '';
  if (!text) return;
  fs.appendFileSync('${CLAUDE_LOG}', 'input ' + JSON.stringify(text) + '\n');
  write('user', { role: 'user', content: text });
  write('assistant', { role: 'assistant', id: 'm' + count, model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
  prompt();
});
`;

/** The texts of the user in every transcript, so a second session would show too. */
const transcriptTexts = () => {
  let files;
  try { files = readdirSync(PROJECTS, { recursive: true }); } catch { return []; }
  return files.filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) => read(join(PROJECTS, file)).split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    .filter((row) => row.type === 'user')
    .map((row) => row.message.content);
};

// ─── The machine is clean ─────────────────────────────────────────────────────

const absent = ['git', 'jq', 'tmux', 'herdr', 'curl', 'sudo', ...(CASE === 'desktop' ? ['node', 'npm'] : [])];
for (const tool of absent) {
  if (onPath(tool)) fail(`the image has ${tool}, so this run proves nothing`);
}
const nuget = await lookup('api.nuget.org', { all: true }).then((found) => found.map(({ address }) => address).join(', '), (error) => error.code);
if (nuget !== '127.0.0.1') fail(`api.nuget.org is not blocked (it resolves to ${nuget}), so this run proves nothing`);
mkdirSync(join(HOME, '.local', 'bin'), { recursive: true });
writeFileSync(join(HOME, '.local', 'bin', 'claude'), FAKE_CLAUDE, { mode: 0o755 });
mkdirSync(join(HOME, 'fake-prompt'));
writeFileSync(PROMPT_SCRIPT, FAKE_PROMPT);

// ─── The first start ──────────────────────────────────────────────────────────

const [file, args, extra] = CASE === 'npx'
  ? ['npx', ['--yes', '--package', '/subject/core.tgz', 'overdeck', 'serve', '--no-open', '--port', String(PORT)], {}]
  : [process.execPath, ['/app/node_modules/@overdeck/core/dist/dashboard/server.js'],
      // apps/desktop/src/server.ts
      { OVERDECK_MODE: 'desktop', OVERDECK_NO_BROWSER: '1', API_PORT: String(PORT), OVERDECK_PORT: String(PORT), DASHBOARD_URL: URL_BASE }];
const log = createWriteStream(SERVER_LOG);

/** Starts the dashboard and answers the process id of its server, which is not `previousPid`. */
async function startDashboard(what, previousPid) {
  const dashboard = spawn(file, args, { env: { ...ENV, ...extra }, cwd: HOME, stdio: ['ignore', 'pipe', 'pipe'] });
  dashboard.stdout.pipe(log, { end: false });
  dashboard.stderr.pipe(log, { end: false });
  dashboard.on('error', (error) => fail(`the dashboard did not start: ${error.message}`));
  const ended = (code) => fail(`the dashboard ended with ${code}`);
  dashboard.on('exit', ended);
  const pid = await until(what, async () => {
    const health = await fetch(`${URL_BASE}/api/health`).then((response) => (response.ok ? response.json() : undefined), () => undefined);
    return health && health.pid !== previousPid ? health.pid : undefined;
  });
  return {
    pid,
    kill: async () => {
      dashboard.off('exit', ended);
      const gone = new Promise((resolve) => dashboard.once('exit', resolve));
      process.kill(pid, 'SIGKILL');
      await gone;
    },
  };
}

const firstRun = await startDashboard('the dashboard answers');

// ─── The installation brought no graphics card parts (PAN-7650) ───────────────

const npxFolder = join(HOME, '.npm', '_npx');
const installed = CASE === 'npx' ? readdirSync(npxFolder).map((name) => join(npxFolder, name, 'node_modules')) : ['/app/node_modules'];
for (const folder of installed) {
  const onnx = readdirSync(folder, { recursive: true }).find((path) => basename(path) === 'onnxruntime-node');
  if (onnx) fail(`the installation has ${join(folder, onnx)}, whose install script needs api.nuget.org`);
}
console.log(`✓ no onnxruntime-node in ${installed.join(', ')}`);

// ─── The first conversation, before Overdeck has its tools ────────────────────

const conversation = await api('POST', '/api/conversations', { message: TEXT, model: 'claude-opus-5-6', harness: 'claude-code' })
  .catch((error) => fail(error.message));
console.log(`✓ created conversation ${conversation.name}`);

const startWait = async () => {
  const answer = await api('GET', '/api/conversations');
  const row = (Array.isArray(answer) ? answer : answer.conversations).find(({ name }) => name === conversation.name);
  if (!row) fail('the conversation is not in the list');
  if (row.startWait?.state === 'failed') fail(`the conversation did not start: ${row.startWait.line}`);
  return row.startWait;
};

await until('the conversation says that Overdeck installs its tools', async () => {
  const wait = await startWait();
  if (wait?.action) fail(`it asks for ${JSON.stringify(wait)} before the tools are there`);
  return wait?.state === 'working' && wait.line.startsWith('Setting up Overdeck') ? true : undefined;
});

await until('Overdeck got its tools', async () => {
  const { starting, targets } = await api('GET', '/api/prereqs/installs');
  for (const name of ['tools', 'herdr']) {
    const { block, job } = targets[name];
    if (block || job.state === 'failed') fail(`${name}: ${block ?? job.message}`);
  }
  return !starting && ['tools', 'herdr'].every((name) => ['idle', 'succeeded'].includes(targets[name].job.state)) ? true : undefined;
});

const signInButton = async () => {
  const action = (await startWait())?.action;
  return action?.kind === 'sign-in' && action.terminal === 'claude' && action.label === 'Sign in to Claude' ? true : undefined;
};
await until('the conversation asks for the sign-in', signInButton);
await api('POST', `/api/conversations/${conversation.name}/scheduled-messages`, { message: SECOND_TEXT, forStart: true })
  .catch((error) => fail(error.message));

// ─── The dashboard dies while the messages wait ───────────────────────────────

await firstRun.kill();
await startDashboard('the dashboard answers again after SIGKILL', firstRun.pid);
await until('the conversation still asks for the sign-in', signInButton);
if (transcriptTexts().length > 0) fail('a message went out before the sign-in');

writeFileSync(SIGNED_IN, '');
await until('the conversation started', async () => (await startWait() === null ? true : undefined));
await until('a text arrived in the conversation', () => (transcriptTexts().length > 0 ? true : undefined));
const arrived = JSON.stringify(transcriptTexts());
if (arrived !== JSON.stringify([`${TEXT}\n\n${SECOND_TEXT}`])) fail(`expected each text once and in order, the transcript has ${arrived}`);

const claudeLog = read(CLAUDE_LOG);
for (const tool of ['node', 'git']) {
  if (!new RegExp(`^tool ${tool} /\\S+ .*\\d`, 'm').test(claudeLog)) fail(`${tool} does not work in the shell of the agent`);
}
console.log(claudeLog.split('\n').filter((line) => /^(?:tool|input) /.test(line)).join('\n'));
process.exit(0);
