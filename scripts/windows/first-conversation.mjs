#!/usr/bin/env node
/**
 * PAN-531: a conversation in the packed Windows app, with a stand-in for Claude Code.
 *
 * Usage: node --import tsx scripts/windows/first-conversation.mjs <Overdeck.exe> <output folder>
 *
 * The stand-in must be `%USERPROFILE%\.local\bin\claude.exe`, and `herdr.exe` must
 * be on PATH. The script writes the settings of a new user into `~/.overdeck`, so
 * it refuses to run where Overdeck is already set up. It starts the app as a user
 * does and then talks to it only through the routes that the window uses. A step
 * that fails ends the script with exit code 1. The output folder then holds the
 * app's own output, the logs, the launcher and the text of every pane.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const [app, out] = process.argv.slice(2).map((path) => resolve(path));
if (!app || !out || !existsSync(app)) {
  console.error('Usage: node --import tsx scripts/windows/first-conversation.mjs <Overdeck.exe> <output folder>');
  process.exit(1);
}
const home = join(homedir(), '.overdeck');
if (['config.yaml', 'projects.yaml', 'internal-token'].some((name) => existsSync(join(home, name)))) {
  console.error(`Overdeck is already set up in ${home}: this script is for a computer without it.`);
  process.exit(1);
}
mkdirSync(out, { recursive: true });

const { HerdrApiClient } = await import('../../src/lib/terminal-backends/herdr-api.ts');
const { readHerdrPaneText } = await import('../../src/lib/terminal-backends/herdr.ts');
const { herdrSessionName } = await import('../../src/lib/terminal-backends/select.ts');

const ORIGIN = 'http://127.0.0.1:7825';
const appLog = join(out, 'app.log');
const herdrLog = join(home, 'logs', `herdr-${herdrSessionName()}.log`);
const herdr = new HerdrApiClient();
const started = Date.now();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const text = (error) => (error instanceof Error ? `${error.message}${error.cause ? ` (${error.cause})` : ''}` : String(error)).replace(/\s+/g, ' ');

/** The first truthy answer of `read`; throws what `what` names after `ms`. */
async function until(what, ms, read) {
  const deadline = Date.now() + ms;
  let last = '';
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
      last = '';
    } catch (error) {
      last = `: ${text(error)}`;
    }
    if (Date.now() > deadline) throw new Error(`${what} did not come within ${ms / 1000} s${last}`);
    await sleep(500);
  }
}

async function step(name, action) {
  const detail = await action().catch((error) => { throw new Error(`${name}: ${text(error)}`); });
  console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s] ok  ${name}${detail ? ` (${detail})` : ''}`);
}

/** The process ids of every running program with this file name. */
function pidsOf(image) {
  const { stdout } = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  return [...stdout.matchAll(/^"[^"]+","(\d+)"/gm)].map((match) => Number(match[1]));
}

async function request(method, path, body, ms = 120_000) {
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN, 'content-type': 'application/json',
      'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(ms),
  });
  const answer = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status} ${answer.slice(0, 1_000)}`);
  return answer;
}

let name = '';
const conversation = (action) => `/api/conversations/${encodeURIComponent(name)}/${action}`;
const messages = () => request('GET', conversation('messages'));
/** Wait until the message route returns the answer of the stand-in to `message`. */
const answerTo = (message) => until(`the answer to "${message}"`, 90_000, async () => (await messages()).includes(`fake-reply:${message}`));
const transcripts = () => globSync('*/*.jsonl', { cwd: join(homedir(), '.claude', 'projects') });

/** Print what explains a failure, and keep it in the output folder. */
async function keepEvidence() {
  for (const path of [herdrLog, ...globSync('conversations/*/launcher.sh', { cwd: home }).map((file) => join(home, file))]) {
    if (existsSync(path)) copyFileSync(path, join(out, basename(path)));
  }
  let panes = '';
  try {
    const { snapshot } = await herdr.call('session.snapshot', {});
    for (const { pane_id } of snapshot.panes) {
      panes += `--- pane ${pane_id}\n${await readHerdrPaneText(pane_id, 200, 'recent', herdr).catch(text)}\n`;
    }
  } catch (error) {
    panes += `Herdr gave no panes: ${text(error)}\n`;
  }
  writeFileSync(join(out, 'panes.txt'), panes);
  console.log(panes);
  for (const [title, path] of [['Herdr log', herdrLog], ['log of the app and its dashboard', appLog]]) {
    console.log(`--- ${title}\n${existsSync(path) ? readFileSync(path, 'utf8').slice(-30_000) : 'there is none'}`);
  }
}

try {
  const project = join(homedir(), 'first project');
  await step('a new user with one project', async () => {
    mkdirSync(project);
    writeFileSync(join(project, 'README.md'), 'first project\n');
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=probe', '-c', 'user.email=probe@overdeck.invalid', 'commit', '-q', '-m', 'init']]) {
      const { status, stderr } = spawnSync('git', args, { cwd: project, encoding: 'utf8' });
      if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
    }
    mkdirSync(home, { recursive: true });
    // The stand-in starts no hooks, so it proves nothing about the default mode `auto`. #8132 switches to it.
    writeFileSync(join(home, 'config.yaml'), 'claude:\n  permissionMode: bypass\n');
    writeFileSync(join(home, 'projects.yaml'), `projects:\n  first:\n    name: first\n    path: ${JSON.stringify(project)}\n`);
  });

  await step('the app starts, and its dashboard is healthy', async () => {
    // ensureHerdr does nothing when CI is set. The other names come from a Git Bash that may have started this script.
    const { CI, MSYSTEM, SHELL, ...env } = process.env;
    const log = openSync(appLog, 'a');
    spawn(app, [], { env, stdio: ['ignore', log, log] }).on('error', (error) => console.log(`the app: ${text(error)}`));
    await until('the health route', 120_000, async () => (await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(5_000) })).ok);
  });

  await step('the app has started Herdr', () => until('an answer of Herdr', 60_000, async () => {
    const { version } = await herdr.call('ping', {});
    return `Herdr ${version}`;
  }));

  await step('a new conversation answers its first message', async () => {
    const created = JSON.parse(await request('POST', '/api/conversations', { message: 'first message', cwd: project, projectKey: 'first' }));
    name = created.name;
    if (!name) throw new Error(`no name in ${JSON.stringify(created).slice(0, 500)}`);
    await answerTo('first message');
    return name;
  });

  await step('it answers a second message', async () => {
    await request('POST', conversation('message'), { message: 'second message' });
    await answerTo('second message');
  });

  await step('stop ends the agent', async () => {
    if (pidsOf('claude.exe').length === 0) throw new Error('no claude.exe runs before the stop');
    await request('POST', conversation('stop'));
    await until('the end of claude.exe', 20_000, () => pidsOf('claude.exe').length === 0);
  });

  await step('resume continues the same session', async () => {
    // Resume waits up to 30 s for the signal of a hook, which the stand-in never gives.
    await request('POST', conversation('resume'), {}, 90_000);
    // The route leaves the row `ended`. The list, or the pass every 10 s, sees the agent and sets it `active`.
    await until('the active conversation in the list', 30_000, async () =>
      JSON.parse(await request('GET', '/api/conversations')).some((row) => row.name === name && row.status === 'active'));
    await request('POST', conversation('message'), { message: 'third message' });
    await answerTo('third message');
    const all = await messages();
    for (const earlier of ['first message', 'second message']) {
      if (!all.includes(`fake-reply:${earlier}`)) throw new Error(`the answer to "${earlier}" is gone`);
    }
    if (transcripts().length !== 1) throw new Error(`the conversation has ${transcripts().length} transcripts: ${transcripts().join(', ')}`);
    return `one transcript, ${transcripts()[0]}`;
  });

  await step('Herdr and the agent live on after the app ends', async () => {
    // CloseMainWindow asks the window to close, as a click on X does.
    const { stdout } = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-Process ${basename(app, '.exe')} | Where-Object MainWindowHandle -ne 0 | ForEach-Object { "window '$($_.MainWindowTitle)' asked: $($_.CloseMainWindow())" }`,
    ], { encoding: 'utf8' });
    const asked = stdout.trim() || 'no window was found';
    const closed = await until('the end of the app', 30_000, () => pidsOf(basename(app)).length === 0).catch(() => false);
    if (!closed) spawnSync('taskkill', ['/F', '/IM', basename(app)]);
    await until('the end of the app after taskkill /F', 10_000, () => pidsOf(basename(app)).length === 0);
    await herdr.call('ping', {});
    if (pidsOf('claude.exe').length === 0) throw new Error('claude.exe ended with the app');
    return `${asked}; ${closed ? 'the app closed' : 'the app was killed, because it did not close within 30 s'}`;
  });
} catch (error) {
  console.log(`FAILED  ${text(error)}`);
  process.exitCode = 1;
  await keepEvidence();
} finally {
  // Without /T: the tree of the app includes the Herdr server.
  spawnSync('taskkill', ['/F', '/IM', basename(app)]);
  await herdr.call('server.stop', {}).catch(() => {});
}
process.exit();
