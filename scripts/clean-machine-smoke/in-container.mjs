/**
 * The part of the clean-machine smoke that runs in the container (PAN-8103); see
 * ../clean-machine-smoke.sh. Node.js built-ins only. Exit 0: the text arrived. Exit 1: it did not,
 * or a tool is missing.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CASE = process.argv[2];
const HOME = '/tmp/home';
const PORT = 3011;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const TEXT = 'hello from a clean machine';
const CLAUDE_LOG = '/logs/claude.log';
const SERVER_LOG = '/logs/dashboard.log';
const PATH = ['/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
/** What a login session of a new user has, and nothing else. */
const ENV = { HOME, PATH, USER: 'newuser', LOGNAME: 'newuser', SHELL: '/bin/bash', LANG: 'C.UTF-8', TERM: 'xterm-256color', OVERDECK_TELEMETRY: '0' };
/** Below the 15 minutes of the CI job, so a failure still prints its logs. */
const DEADLINE = Date.now() + 10 * 60_000;

const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

function fail(message) {
  console.error(`::error::clean-machine ${CASE}: ${message}`);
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
 * Like Claude Code, it runs the SessionStart hooks that the user's settings.json names and then reads
 * its prompt. It has only the PATH that Overdeck gave the agent, so Node.js must come from there.
 */
const FAKE_CLAUDE = `#!/bin/bash
case "$1" in --version|-v) echo "2.1.358 (Claude Code)"; exit 0 ;; esac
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
printf '❯ '
while IFS= read -r line; do
  printf 'input %s\\n' "$line" >> ${CLAUDE_LOG}
  printf '❯ '
done
sleep 3600
`;

// ─── The machine is clean ─────────────────────────────────────────────────────

const absent = ['git', 'jq', 'tmux', 'herdr', 'curl', 'sudo', ...(CASE === 'desktop' ? ['node', 'npm'] : [])];
for (const tool of absent) {
  if (onPath(tool)) fail(`the image has ${tool}, so this run proves nothing`);
}
mkdirSync(join(HOME, '.local', 'bin'), { recursive: true });
writeFileSync(join(HOME, '.local', 'bin', 'claude'), FAKE_CLAUDE, { mode: 0o755 });

// ─── The first start ──────────────────────────────────────────────────────────

const [file, args, extra] = CASE === 'npx'
  ? ['npx', ['--yes', '--package', '/subject/core.tgz', 'overdeck', 'serve', '--no-open', '--port', String(PORT)], {}]
  : [process.execPath, ['/app/node_modules/@overdeck/core/dist/dashboard/server.js'],
      // apps/desktop/src/server.ts
      { OVERDECK_MODE: 'desktop', OVERDECK_NO_BROWSER: '1', API_PORT: String(PORT), OVERDECK_PORT: String(PORT), DASHBOARD_URL: URL_BASE }];
const dashboard = spawn(file, args, { env: { ...ENV, ...extra }, cwd: HOME, stdio: ['ignore', 'pipe', 'pipe'] });
const log = createWriteStream(SERVER_LOG);
dashboard.stdout.pipe(log);
dashboard.stderr.pipe(log);
dashboard.on('error', (error) => fail(`the dashboard did not start: ${error.message}`));
dashboard.on('exit', (code) => fail(`the dashboard ended with ${code}`));

await until('the dashboard answers', () => fetch(`${URL_BASE}/api/health`).then((response) => (response.ok ? true : undefined), () => undefined));

await until('Overdeck got its tools', async () => {
  const { starting, targets } = await api('GET', '/api/prereqs/installs');
  for (const name of ['tools', 'herdr']) {
    const { block, job } = targets[name];
    if (block || job.state === 'failed') fail(`${name}: ${block ?? job.message}`);
  }
  return !starting && ['tools', 'herdr'].every((name) => ['idle', 'succeeded'].includes(targets[name].job.state)) ? true : undefined;
});

// ─── The first conversation ───────────────────────────────────────────────────

const conversation = await api('POST', '/api/conversations', { message: TEXT, model: 'claude-opus-5-6', harness: 'claude-code' })
  .catch((error) => fail(error.message));
console.log(`✓ created conversation ${conversation.name}`);

await until('the text arrived in the conversation', () => (read(CLAUDE_LOG).split('\n').some((line) => line.startsWith('input ') && line.includes(TEXT)) ? true : undefined));

const claudeLog = read(CLAUDE_LOG);
for (const tool of ['node', 'git']) {
  if (!new RegExp(`^tool ${tool} /\\S+ .*\\d`, 'm').test(claudeLog)) fail(`${tool} does not work in the shell of the agent`);
}
console.log(claudeLog.split('\n').filter((line) => /^(?:tool|input) /.test(line)).join('\n'));
process.exit(0);
