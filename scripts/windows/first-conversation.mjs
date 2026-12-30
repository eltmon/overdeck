#!/usr/bin/env node
/**
 * PAN-531: a conversation in the packed Windows app, with a stand-in for Claude Code.
 * PAN-8131: the app gets Git, Node.js and Herdr by itself, and changes nothing else.
 *
 * Usage: node first-conversation.mjs <Overdeck.exe> <output folder>
 *
 * The workflow bundles this file with `bun build`; `visible-windows.ps1` must lie beside
 * it. The stand-in must be `%USERPROFILE%\.local\bin\claude.exe`, and PATH must hold no
 * Git, Node.js or Herdr. The script writes a project into `~/.overdeck`, so it
 * refuses to run where Overdeck is already set up. It starts the app as a user
 * does and then talks to it only through the routes that the window uses. A step
 * that fails ends the script with exit code 1. The output folder then holds the
 * app's own output, the logs, the launcher and the text of every pane.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const [app, out] = process.argv.slice(2).map((path) => resolve(path));
if (!app || !out || !existsSync(app)) {
  console.error('Usage: node first-conversation.mjs <Overdeck.exe> <output folder>');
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
const tools = join(home, 'tools');
const tool = (...inner) => join(tools, 'bin', ...inner);
const windowsLog = join(out, 'windows.jsonl');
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

/** Without the first command, PowerShell prints the `ö` of the user's folder in an old character set. */
const powershell = (command) => spawnSync('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); ${command}`], { encoding: 'utf8', windowsHide: true }).stdout.trim();

/** What an installer could change for the whole computer: the variables of new programs, and Git's own key. */
const registry = () => Object.fromEntries([
  'HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Software\\GitForWindows', 'HKLM\\SOFTWARE\\GitForWindows',
].map((key) => [key, spawnSync('reg.exe', ['query', key, '/s'], { encoding: 'utf8' }).stdout.trim()]));

const visibleWindows = () => (existsSync(windowsLog) ? readFileSync(windowsLog, 'utf8') : '')
  .split(/\r?\n/).slice(0, -1).map((line) => JSON.parse(line.replace(/^\uFEFF/, '')));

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
  for (const path of [herdrLog, join(home, 'herdr', 'config.toml'), join(homedir(), '.claude', 'settings.json'), ...globSync('conversations/*/launcher.sh', { cwd: home }).map((file) => join(home, file))]) {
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

const before = registry();
let windowWatch;
try {
  const project = join(homedir(), 'first project');
  await step('a new user with one project, and without Git, Node.js and Herdr', async () => {
    for (const command of ['git', 'node', 'herdr']) {
      const { status, stdout } = spawnSync('where.exe', [command], { encoding: 'utf8' });
      if (status === 0) throw new Error(`${command} is already on this computer: ${stdout}`);
    }
    if (existsSync(join(process.env.ProgramFiles, 'Git'))) throw new Error('Git for Windows is already on this computer');
    mkdirSync(project);
    writeFileSync(join(project, 'README.md'), 'first project\n');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'projects.yaml'), `projects:\n  first:\n    name: first\n    path: ${JSON.stringify(project)}\n`);
  });

  await step('every visible window is recorded', async () => {
    windowWatch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dirname(process.argv[1]), 'visible-windows.ps1'), windowsLog],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    await until('the first look at the windows', 60_000, () => visibleWindows().some(({ ready }) => ready));
    return `${visibleWindows().length - 1} before the start`;
  });

  await step('the app starts, and its dashboard is healthy', async () => {
    // ensureHerdr does nothing when CI is set. The other names come from a Git Bash that may have started this script.
    const { CI, MSYSTEM, SHELL, ...env } = process.env;
    const log = openSync(appLog, 'a');
    spawn(app, [], { env, stdio: ['ignore', log, log] }).on('error', (error) => console.log(`the app: ${text(error)}`));
    await until('the health route', 240_000, async () => (await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(5_000) })).ok);
  });

  await step('the app gets Node.js, Git and Herdr by itself, and names them with their size', async () => {
    const named = {};
    const jobs = await until('the end of both installs', 8 * 60_000, async () => {
      const { targets } = JSON.parse(await request('GET', '/api/prereqs/installs'));
      const both = [targets.tools.job, targets.herdr.job];
      for (const { missing } of both) for (const name of missing?.names ?? []) named[name] = missing.bytes;
      return (both.some(({ state }) => state === 'failed') || both.every(({ state }) => state === 'succeeded')) && both;
    });
    for (const job of jobs) if (job.state !== 'succeeded') throw new Error(JSON.stringify(jobs));
    const megabytes = Object.entries(named).map(([label, bytes]) => `${label} ${(bytes / 1e6).toFixed(0)} MB`).join(', ');
    if (['Node.js', 'Git', 'Herdr'].some((label) => !(named[label] > 0))) throw new Error(`the page could name only: ${megabytes}`);
    return `${megabytes}; the first two are one download job`;
  });

  await step('the app has started Herdr', () => until('an answer of Herdr', 60_000, async () => {
    const { version } = await herdr.call('ping', {});
    return `Herdr ${version}`;
  }));

  await step('no tool opened a window', async () => {
    windowWatch.kill();
    const opened = visibleWindows().filter((window) => window.before === false);
    const isTool = ({ path, name }) => path?.toLowerCase().startsWith(tools.toLowerCase()) || /^(conhost|OpenConsole|WindowsTerminal)$/i.test(name ?? '');
    if (opened.some(isTool)) throw new Error(JSON.stringify(opened.filter(isTool)));
    if (!opened.some(({ name }) => name === basename(app, '.exe'))) throw new Error(`the window of the app itself was not seen, so this proves nothing: ${JSON.stringify(opened)}`);
    return `opened: ${opened.map(({ name, title }) => `${name} '${title}'`).join(', ')}`;
  });

  await step('the tools are complete, and Windows does not call Herdr a file from the internet', async () => {
    for (const file of [['git', 'cmd', 'git.exe'], ['git', 'bin', 'bash.exe'], ['git', 'LICENSE.txt'], ['git', 'SOURCE.txt'], ['node', 'node.exe'], ['node', 'npm.cmd'], ['herdr', 'herdr.exe']]) {
      if (!existsSync(tool(...file))) throw new Error(`${tool(...file)} is missing`);
    }
    const mark = powershell(`(Get-Item -LiteralPath '${tool('herdr', 'herdr.exe').replaceAll("'", "''")}' -Stream *).Stream -join ' '`);
    if (mark !== ':$DATA') throw new Error(`herdr.exe has the streams "${mark}"`);
    return [['git', 'cmd', 'git.exe'], ['node', 'node.exe'], ['herdr', 'herdr.exe']]
      .map((file) => spawnSync(tool(...file), ['--version'], { encoding: 'utf8', windowsHide: true }).stdout.trim().split('\n')[0]).join(', ');
  });

  await step('the hooks of Claude Code are registered with a Node.js that exists', () => until('the hooks', 60_000, () => {
    const { hooks = {} } = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
    const ours = Object.values(hooks).flat().flatMap((entry) => entry.hooks).filter((hook) => JSON.stringify(hook).includes('overdeck-hook.cjs'));
    const node = ours[0]?.command;
    if (node && !existsSync(node)) throw new Error(`${node} does not exist`);
    return node && `${ours.length} hooks with ${node}`;
  }));

  await step('the Git that the app got makes the project a repository', async () => {
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=probe', '-c', 'user.email=probe@overdeck.invalid', 'commit', '-q', '-m', 'init']]) {
      const { status, stderr, error } = spawnSync(tool('git', 'cmd', 'git.exe'), args, { cwd: project, encoding: 'utf8' });
      if (status !== 0) throw new Error(`git ${args[0]}: ${stderr ?? text(error)}`);
    }
  });

  await step('a new conversation answers its first message', async () => {
    const created = JSON.parse(await request('POST', '/api/conversations', { message: 'first message', cwd: project, projectKey: 'first' }));
    name = created.name;
    if (!name) throw new Error(`no name in ${JSON.stringify(created).slice(0, 500)}`);
    await answerTo('first message');
    return name;
  });

  await step('its pane runs the Git Bash that the app got', async () => {
    const running = powershell('(Get-Process bash).Path | Sort-Object -Unique').split(/\r?\n/).filter(Boolean);
    if (running.length === 0 || running.some((path) => !path.toLowerCase().startsWith(tools.toLowerCase()))) throw new Error(`bash runs from: ${running.join(', ') || 'nowhere'}`);
    return running.join(', ');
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

  await step('CLIProxy, which no model needed, is not on the disk, and the settings of Windows are as before', async () => {
    const cliproxy = globSync('bin/cliproxy*', { cwd: home });
    if (cliproxy.length > 0) throw new Error(`found ${cliproxy.join(', ')}`);
    const after = registry();
    for (const [key, value] of Object.entries(before)) if (after[key] !== value) throw new Error(`${key} was:\n${value}\nand is:\n${after[key]}`);
    if (after['HKCU\\Software\\GitForWindows']) throw new Error('there is a key of Git for Windows');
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
  windowWatch?.kill();
  // Without /T: the tree of the app includes the Herdr server.
  spawnSync('taskkill', ['/F', '/IM', basename(app)]);
  await herdr.call('server.stop', {}).catch(() => {});
}
process.exit();
