#!/usr/bin/env node
/**
 * PAN-531: a conversation in the packed Windows app.
 * PAN-8131: the app gets Git, Node.js and Herdr by itself, and changes nothing else.
 * PAN-8132: with the real Claude Code, from the first message of a new user to a resume. Only the
 * API behind it is a stand-in (`stand-in-api.mjs`).
 * PAN-8238: files attached to a message reach that API as they are, and an install of Claude Code
 * that is cut off is done again.
 * PAN-8228: a close request ends the app at its first start, after its dialog and with it open.
 * PAN-8317: the sign-in also runs without a window, and ends when the page says so.
 * PAN-8315: that dialog waits while Home shows the first screen, so it comes at the second start.
 *
 * Usage: node first-conversation.mjs <Overdeck.exe> <output folder>
 *
 * The workflow bundles this file with `bun build`; `visible-windows.ps1` must lie beside
 * it. The computer must have no Git, Node.js, Herdr or Claude Code. The script changes
 * the settings of Claude Code, so it refuses to run where Overdeck is already set up.
 * It starts the app as a user does and then talks to it only through the routes that
 * the window uses. A step
 * that fails ends the script with exit code 1. The output folder then holds the
 * app's own output, the logs, the launcher and the text of every pane.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, globSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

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

const { QUESTION, startStandInApi } = await import('./stand-in-api.mjs');
const { procLines } = await import('./log-check.mjs');
const { attachmentMention } = await import('../../packages/contracts/src/attachment-mentions.ts');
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

/** The class of a native dialog, and of the window of the app. Edge has windows of the second class too. */
const DIALOG = '#32770';
const APP_WINDOW = 'Chrome_WidgetWin_1';

/**
 * Every visible top-level window of the app with this class: its title and whether it is enabled. With
 * `close`, each one also gets a close request (WM_CLOSE), and `posted` is the time of that request.
 * .NET's `CloseMainWindow` cannot do this: it sends nothing to a window that a dialog has disabled.
 */
function windowsOfApp(windowClass, { close = false } = {}) {
  // Encoded, because the quotes of the signatures do not survive `-Command`.
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AppWindows {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string windowClass, string title);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
}
'@
$pids = @(${pidsOf(basename(app)).join(',')})
$window = [IntPtr]::Zero
for (;;) {
  # $null would become "", which finds only windows without a title.
  $window = [AppWindows]::FindWindowEx([IntPtr]::Zero, $window, '${windowClass}', [NullString]::Value)
  if ($window -eq [IntPtr]::Zero) { break }
  $owner = [uint32]0
  $null = [AppWindows]::GetWindowThreadProcessId($window, [ref]$owner)
  if ($pids -notcontains $owner -or -not [AppWindows]::IsWindowVisible($window)) { continue }
  $title = [Text.StringBuilder]::new(256)
  $null = [AppWindows]::GetWindowText($window, $title, 256)
  $found = @{ title = $title.ToString(); enabled = [AppWindows]::IsWindowEnabled($window) }
  if (${close ? '$true' : '$false'}) {
    $found.posted = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (-not [AppWindows]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw "no close request for '$($found.title)'" }
  }
  $found | ConvertTo-Json -Compress
}`;
  const { status, stdout, stderr } = spawnSync('powershell.exe', ['-NoProfile', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  if (status !== 0) throw new Error(`PowerShell could not look at the windows: ${stderr}`);
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

/** What an installer could change for the whole computer: the variables of new programs, and Git's own key. */
const registry = () => Object.fromEntries([
  'HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Software\\GitForWindows', 'HKLM\\SOFTWARE\\GitForWindows',
].map((key) => [key, spawnSync('reg.exe', ['query', key, '/s'], { encoding: 'utf8' }).stdout.trim()]));

/** Do what makes Overdeck install Claude Code, and return the process id of its npm. */
async function catchNpm(startInstall) {
  // PowerShell needs a second to start, so it looks for npm before there is one.
  const look = spawn('powershell.exe', ['-NoProfile', '-Command',
    "'ready'; do { $npm = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*npm-cli.js*install*' } } until ($npm); @($npm)[0].ProcessId",
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let printed = '';
  look.stdout.setEncoding('utf8').on('data', (chunk) => { printed += chunk; });
  try {
    await until('PowerShell', 60_000, () => printed.includes('ready'));
    startInstall();
    const deadline = Date.now() + 5 * 60_000;
    while (!/\d+\s/.test(printed)) {
      if (Date.now() > deadline) throw new Error('no npm was seen');
      await sleep(10);
    }
    return /\d+/.exec(printed)[0];
  } finally {
    look.kill();
  }
}

const visibleWindows = () => (existsSync(windowsLog) ? readFileSync(windowsLog, 'utf8') : '')
  .split(/\r?\n/).slice(0, -1).map((line) => JSON.parse(line));

/** The windows of a tool of Overdeck, or of a terminal, that opened after the start of the script. */
const toolWindows = () => visibleWindows().filter(({ before: old, path, name }) => old === false &&
  ([tools, join(homedir(), '.local')].some((folder) => path?.toLowerCase().startsWith(folder.toLowerCase())) || /^(conhost|OpenConsole|WindowsTerminal)$/i.test(name ?? '')));

/** The answer to a request; `body` is sent as JSON, or as it is when it is a form. */
async function ask(method, path, body, ms = 120_000) {
  const form = body instanceof FormData;
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      // The window sends both. Without the second one the start counts as one by a script, and does not wait.
      origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...(form ? {} : { 'content-type': 'application/json' }),
      'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(),
      // PowerShell blocks this script for seconds, and the server ends an idle connection after five.
      connection: 'close',
    },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(ms),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status} ${(await response.text()).slice(0, 1_000)}`);
  return response;
}
const request = async (...args) => (await ask(...args)).text();

/** A real PNG of one color, 32 by 32 pixels. */
function png(gray) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [data.length, crc32(body)].map((number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(number); return bytes; });
    return Buffer.concat([length, body, sum]);
  };
  const size = 32;
  // Eight bits for each color, red, green and blue. Every row begins with the number of its filter, 0.
  const header = Buffer.from([0, 0, 0, size, 0, 0, 0, size, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(size * 3, gray)]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(size).fill(row)))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Send a file as paste, drop and the button do, and return the path that the page puts into the message. */
async function upload(route, { file, type, bytes }) {
  const form = new FormData();
  form.set('file', new Blob([bytes], { type }), file);
  form.set('filename', file);
  form.set('mimeType', type);
  const { path } = JSON.parse(await request('POST', route, form));
  if (!path?.includes('/conversation-attachments/')) throw new Error(`the page cannot use the path ${path}`);
  return path;
}

let name = '';
const conversation = (action) => `/api/conversations/${encodeURIComponent(name)}/${action}`;
const messages = () => request('GET', conversation('messages'));
/** Wait until the message route returns this answer of the stand-in API. */
const reply = (words, ms = 90_000) => until(`the answer "mock-reply:${words}"`, ms, async () => (await messages()).includes(`mock-reply:${words}`));
const say = (message) => request('POST', conversation('message'), { message });
const row = async () => JSON.parse(await request('GET', '/api/conversations')).find((conv) => conv.name === name);
/** The page can show this picture of the conversation. */
async function showsPicture({ path, bytes }) {
  const response = await ask('GET', conversation(`attachments/${basename(path)}`));
  const type = response.headers.get('content-type');
  if (response.status !== 200 || type !== 'image/png') throw new Error(`the picture came with ${response.status} and ${type}`);
  if (!bytes.equals(Buffer.from(await response.arrayBuffer()))) throw new Error('the picture has other bytes');
}
/** Wait until the row keeps its message and says one of these lines. */
const waitsFor = (lines, ms) => until(`the row that says ${lines}`, ms, async () => {
  const { startWait, spawnError } = await row();
  if (spawnError || startWait?.state === 'failed') throw new Error(JSON.stringify({ startWait, spawnError }));
  return startWait && lines.test(startWait.line) && `"${startWait.line}"${startWait.action ? `, ${JSON.stringify(startWait.action)}` : ''}`;
});
const claudeHome = join(homedir(), '.claude');
const claudeSettings = join(claudeHome, 'settings.json');
/** The transcripts that hold the first answer. Background calls, such as the one for the title, have their own. */
const transcripts = () => globSync('projects/*/*.jsonl', { cwd: claudeHome })
  .filter((file) => readFileSync(join(claudeHome, file), 'utf8').includes('mock-reply:first message'));
/** Every log of Overdeck, and the output of the app. */
const logs = () => [appLog, ...globSync('logs/**/*.log', { cwd: home }).map((file) => join(home, file))].filter((file) => existsSync(file));

/** Ask the window of the app to close. The app has to end within 10 s, and Herdr has to live on. */
async function closeApp() {
  const asked = windowsOfApp(APP_WINDOW, { close: true });
  if (asked.length === 0) throw new Error('no window of the app was found');
  for (;;) {
    const running = pidsOf(basename(app)).length;
    const seconds = (Date.now() - asked[0].posted) / 1000;
    if (seconds > 10) throw new Error('the app did not end within 10 s of the close request');
    if (running === 0) {
      await herdr.call('ping', {});
      return `the app ended after ${seconds.toFixed(1)} s`;
    }
    await sleep(200);
  }
}

/** Wait for the dialog about Windows. It has to disable the window, or closing with it open proves nothing. */
const noticeOpen = () => until('the dialog "Overdeck on Windows" in front of the disabled window', 60_000, () =>
  windowsOfApp(DIALOG).some(({ title }) => title === 'Overdeck on Windows') && windowsOfApp(APP_WINDOW).some(({ enabled }) => !enabled));

/** Print what explains a failure, and keep it in the output folder. */
async function keepEvidence() {
  for (const path of [herdrLog, join(home, 'herdr', 'config.toml'), claudeSettings, join(homedir(), '.claude.json'), ...transcripts().map((file) => join(claudeHome, file)), ...logs(), ...globSync('conversations/*/launcher.sh', { cwd: home }).map((file) => join(home, file))]) {
    if (existsSync(path) && path !== appLog) copyFileSync(path, join(out, basename(path)));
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

const NOTE = 'Die Wörter stehen nur in dieser Datei.';
const picture = { file: 'Bild für Jörg.png', type: 'image/png', bytes: png(120) };
const secondPicture = { file: 'zweites Bild für Jörg.png', type: 'image/png', bytes: png(200) };
const note = { file: 'Notiz für später.txt', type: 'text/plain', bytes: Buffer.from(`${NOTE}\n`) };

const before = registry();
const api = await startStandInApi();
const reachedApi = ({ bytes }) => api.received.some(({ type, source }) => type === 'image' && source.data === bytes.toString('base64'));
let windowWatch;
let signInPane;
try {
  const project = join(homedir(), 'first project');
  await step('a new user, without Git, Node.js, Herdr and Claude Code', async () => {
    for (const command of ['git', 'node', 'herdr', 'claude']) {
      const { status, stdout } = spawnSync('where.exe', [command], { encoding: 'utf8' });
      if (status === 0) throw new Error(`${command} is already on this computer: ${stdout}`);
    }
    if (existsSync(join(process.env.ProgramFiles, 'Git'))) throw new Error('Git for Windows is already on this computer');
    mkdirSync(project);
    writeFileSync(join(project, 'README.md'), 'first project\n');
  });

  await step('every visible window is recorded', async () => {
    windowWatch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dirname(process.argv[1]), 'visible-windows.ps1'), windowsLog],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    await until('the first look at the windows', 60_000, () => visibleWindows().some(({ ready }) => ready));
    return `${visibleWindows().length - 1} before the start`;
  });

  const startApp = async () => {
    // ensureHerdr does nothing when CI is set. The other names come from a Git Bash that may have started this script.
    const { CI, MSYSTEM, SHELL, ...env } = process.env;
    const log = openSync(appLog, 'a');
    spawn(app, [], { env, stdio: ['ignore', log, log] }).on('error', (error) => console.log(`the app: ${text(error)}`));
    await until('the health route', 240_000, async () => (await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(5_000) })).ok);
  };
  await step('the app starts, and its dashboard is healthy', startApp);

  // PAN-8315: the app reads what Home shows when it makes its window. The message below ends the first screen.
  await step('the window opens on the first screen', async () => {
    await until('the window of the app', 60_000, () => windowsOfApp(APP_WINDOW).length > 0);
    const { view } = JSON.parse(await request('GET', '/api/home-view'));
    if (view !== 'simple') throw new Error(`Home shows ${view}`);
  });

  const draftId = randomUUID();
  await step('a picture and a text file, each with a space and an umlaut in its name, are uploaded', async () => {
    for (const file of [picture, note]) file.path = await upload(`/api/conversation-drafts/${draftId}/upload-image`, file);
    return `${picture.path}, ${note.path}`;
  });

  await step('a message sent at once with both files, without a project, is kept until the tools are there', async () => {
    const created = JSON.parse(await request('POST', '/api/conversations', { message: 'first message', draftId, attachments: [picture.path, note.path] }));
    name = created.name;
    if (!name) throw new Error(`no name in ${JSON.stringify(created).slice(0, 500)}`);
    return `${name} ${await waitsFor(/^(Installing Claude Code|Setting up Overdeck)/, 20_000)}`;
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

  const claudeInstalls = async () => {
    await until('the end of the install', 6 * 60_000, async () => {
      const { job } = JSON.parse(await request('GET', '/api/prereqs/installs')).targets.claude;
      return ['succeeded', 'failed'].includes(job.state) && job;
    }).then((job) => { if (job.state !== 'succeeded') throw new Error(JSON.stringify(job)); });
    const said = await waitsFor(/signed in$/, 60_000);
    if (!said.includes('"kind":"sign-in","terminal":"claude"')) throw new Error(`no button for the sign-in: ${said}`);
    return said;
  };
  await step('Claude Code installs by itself, and then the message waits for the sign-in', claudeInstalls);

  await step('at the first start no dialog stands over the first screen, and the app closes', async () => {
    const dialogs = windowsOfApp(DIALOG);
    if (dialogs.length > 0) throw new Error(`open: ${dialogs.map(({ title }) => `'${title}'`).join(', ')}`);
    return closeApp();
  });

  // The message came from outside the first screen, so Home shows everything now, and the dialog comes.
  await step('at the next start the app closes after its dialog', async () => {
    await startApp();
    await noticeOpen();
    windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialog, with the window enabled again', 30_000, () =>
      windowsOfApp(DIALOG).length === 0 && windowsOfApp(APP_WINDOW).some(({ enabled }) => enabled));
    return closeApp();
  });

  await step('the app also closes while that dialog is open', async () => {
    // The dialog shows once. Without the mark of it, the next start shows it again.
    const file = join(process.env.APPDATA, 'Overdeck', 'desktop-settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...settings, windowsNotice: { ...settings.windowsNotice, revision: 0 } }));
    await startApp();
    await noticeOpen();
    return closeApp();
  });

  await step('an install that ends in the middle, with the app, is done again at the next start', async () => {
    const npmPackage = join(homedir(), '.local', 'node_modules', '@anthropic-ai', 'claude-code');
    const program = join(npmPackage, 'bin', 'claude.exe');
    const size = () => statSync(program, { throwIfNoEntry: false })?.size;
    // Without /T: the tree of the app includes the Herdr server.
    const endApp = () => spawnSync('taskkill', ['/F', '/IM', basename(app)]);
    const appIsGone = () => until('the end of the app', 30_000, () => pidsOf(basename(app)).length === 0);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      endApp();
      await appIsGone();
      rmSync(npmPackage, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      // The app installs Claude Code for the kept message. The cut can come before the start is through.
      const npm = await catchNpm(() => { startApp().catch(() => undefined); });
      // npm first puts a small text file at `claude.exe`. Do nothing slow until npm is ended.
      const deadline = Date.now() + 6 * 60_000;
      while (size() === undefined) {
        if (Date.now() > deadline) throw new Error(`npm put nothing at ${program}`);
        await sleep(10);
      }
      const seen = size();
      spawnSync('taskkill', ['/F', '/T', '/PID', npm]);
      endApp();
      await appIsGone();
      const answer = spawnSync(program, ['--version'], { encoding: 'utf8', windowsHide: true });
      if (answer.status === 0) continue;
      await startApp();
      const said = await waitsFor(/^(I|Still i)nstalling Claude Code/, 30_000);
      return `cut ${attempt}: ${seen} bytes, --version: ${answer.error?.code ?? `exit ${answer.status}`}; then ${said}, then ${await claudeInstalls()}`;
    }
    throw new Error(`each of the three cuts came too late: ${program} starts`);
  });

  await step('the sign-in button opens the login of Claude Code in a terminal', async () => {
    const { sessionName } = JSON.parse(await request('POST', '/api/prereqs/terminals/claude'));
    return until('the login in a pane', 60_000, async () => {
      const { snapshot } = await herdr.call('session.snapshot', {});
      signInPane = snapshot.panes.find(({ tokens }) => tokens?.dashboardTerminal === sessionName)?.pane_id;
      if (!signInPane) throw new Error(`no pane belongs to ${sessionName}`);
      const shown = (await readHerdrPaneText(signInPane, 200, 'recent', herdr)).replace(/\s+/g, '');
      const address = /https:\/\/claude\.(ai|com)\/[\w/]*oauth\/authorize/.exec(shown)?.[0];
      if (!address) throw new Error(`the pane shows ${JSON.stringify(shown.slice(-500))}`);
      return address;
    });
  });

  await step('the same login runs without a window, and ends when the page stops it', async () => {
    const signIn = async (body) => JSON.parse(await request(body ? 'POST' : 'GET', '/api/sign-in/claude', body));
    const others = new Set(pidsOf('claude.exe'));
    const own = () => pidsOf('claude.exe').filter((pid) => !others.has(pid));
    const first = await signIn({ do: 'open' });
    if (first.way !== 'browser') throw new Error(JSON.stringify(first));
    await until('the login of Claude Code', 60_000, () => own().length > 0);
    // The page is told "asks" after two reads of a line that Overdeck does not know, or 15 s without an address.
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(1_000)) {
      const { run } = await signIn();
      if (run?.state !== 'open' || run.page !== null) throw new Error(`the sign-in is ${JSON.stringify(run)}`);
    }
    if (toolWindows().length > 0) throw new Error(`a window opened: ${JSON.stringify(toolWindows())}`);
    const { run } = await signIn({ do: 'stop' });
    if (run) throw new Error(`after the stop it is ${JSON.stringify(run)}`);
    await until('the end of the login', 20_000, () => own().length === 0);
    const { snapshot } = await herdr.call('session.snapshot', {});
    const left = snapshot.panes.filter(({ tokens }) => tokens?.dashboardTerminal?.startsWith('reauth-hidden-'));
    if (left.length > 0) throw new Error(`${left.length} hidden terminals are left`);
  });

  await step('after the sign-in the kept message is sent and answered', async () => {
    // Nobody can sign in here. A gateway token is a sign-in too, and it sends Claude Code to the stand-in API.
    const settings = JSON.parse(readFileSync(claudeSettings, 'utf8'));
    settings.env = { ...settings.env, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_AUTH_TOKEN: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    writeFileSync(claudeSettings, `${JSON.stringify(settings, null, 2)}\n`);
    await herdr.call('pane.close', { pane_id: signInPane });
    await reply('first message', 150_000);
    const { startWait, spawnError } = await row();
    if (startWait || spawnError) throw new Error(`the row still says ${JSON.stringify({ startWait, spawnError })}`);
    const sent = readFileSync(join(claudeHome, transcripts()[0]), 'utf8').split('\n')
      .filter((line) => line.includes('mock-reply:first message') && JSON.parse(line).type === 'assistant').length;
    if (sent !== 1) throw new Error(`the message was answered ${sent} times`);
  });

  await step('the agent could read both files, and the page shows the picture', async () => {
    if (!reachedApi(picture)) throw new Error('the picture did not reach the API');
    if (!api.received.some(({ type, text: words }) => type === 'text' && words.includes(NOTE))) throw new Error('the words of the text file did not reach the API');
    await showsPicture(picture);
  });

  await step('no tool opened a window', async () => {
    windowWatch.kill();
    const opened = visibleWindows().filter((window) => window.before === false);
    if (toolWindows().length > 0) throw new Error(JSON.stringify(toolWindows()));
    if (!opened.some(({ name }) => name === basename(app, '.exe'))) throw new Error(`the window of the app itself was not seen, so this proves nothing: ${JSON.stringify(opened)}`);
    return `opened: ${opened.map(({ name, title }) => `${name} '${title}'`).join(', ')}`;
  });

  await step('its pane runs the Git Bash that the app got', async () => {
    const running = powershell('(Get-Process bash).Path | Sort-Object -Unique').split(/\r?\n/).filter(Boolean);
    if (running.length === 0 || running.some((path) => !path.toLowerCase().startsWith(tools.toLowerCase()))) throw new Error(`bash runs from: ${running.join(', ') || 'nowhere'}`);
    return running.join(', ');
  });

  await step('it answers a second message with another picture', async () => {
    secondPicture.path = await upload(conversation('upload-image'), secondPicture);
    const mention = attachmentMention(secondPicture.path);
    await say(`${mention}\nsecond message`);
    await reply('second message');
    if (!reachedApi(secondPicture)) throw new Error(`the picture did not reach the API with ${mention}`);
    await showsPicture(secondPicture);
    return mention;
  });

  await step('a command runs without a prompt, because the hook allows it', async () => {
    await say('run a command please');
    await reply('done mock-output');
    const log = join(home, 'logs', 'auto-approve.log');
    if (!readFileSync(log, 'utf8').includes(`AGENT=conv-${name} tool=Bash`)) throw new Error(`${log} does not name the command`);
  });

  /** The agent asks, `pending` finds the id of the question, `answer` answers it, and the agent replies. */
  const question = async (pending, answer) => {
    const asText = `I would like to know: ${QUESTION}`;
    const replied = 'mock-reply:answered';
    const times = async (words) => (await messages()).split(words).length - 1;
    const before = { [asText]: await times(asText), [replied]: await times(replied) };
    const again = async (words) => await times(words) > before[words];
    await say('ask me something');
    const toolUseId = await until('the pending question', 60_000, pending);
    await until('the question as text', 60_000, () => again(asText));
    await answer(toolUseId);
    await until('the reply to the answer', 90_000, () => again(replied));
    await until('no pending question', 30_000, async () => !await pending());
  };

  await step('the page shows a question of the agent, and the answer given there arrives', () => question(async () => {
    const waiting = JSON.parse(await request('GET', '/api/conversations/pending-input')).find((conv) => conv.name === name)?.pendingAskUserQuestion;
    return waiting?.questions.some((asked) => asked.question === QUESTION) && waiting.toolUseId;
  }, (toolUseId) => request('POST', conversation('message'), {
    // As `buildPendingAnswerRequest` of the page writes it.
    message: `Operator answered the pending question:\n\nQ: ${QUESTION}\nA: Blue`, answersToolUseId: toolUseId,
  })));

  await step('a question is also pending on the agent route, and an answer sent there arrives', () => {
    const agent = `/api/agents/${encodeURIComponent(`conv-${name}`)}`;
    return question(async () => {
      const { questions } = JSON.parse(await request('GET', `${agent}/pending-questions`));
      return questions.find((set) => set.questions.some((asked) => asked.question === QUESTION))?.toolId;
    }, async (toolUseId) => {
      const { deliveryOk, failure } = JSON.parse(await request('POST', `${agent}/answer-question`, { answers: ['Blue'], toolUseId }));
      if (!deliveryOk) throw new Error(`the answer was not delivered: ${failure}`);
    });
  });

  await step('stop ends the agent', async () => {
    if (pidsOf('claude.exe').length === 0) throw new Error('no claude.exe runs before the stop');
    await request('POST', conversation('stop'));
    await until('the end of claude.exe', 20_000, () => pidsOf('claude.exe').length === 0);
    // A stop deletes the attachments that no message names.
    await showsPicture(picture);
  });

  await step('resume continues the same session', async () => {
    await request('POST', conversation('resume'), {}, 90_000);
    // The route leaves the row `ended`. The list, or the pass every 10 s, sees the agent and sets it `active`.
    await until('the active conversation in the list', 30_000, async () => (await row()).status === 'active');
    await say('third message');
    await reply('third message');
    const found = transcripts();
    if (found.length !== 1) throw new Error(`the conversation has ${found.length} transcripts: ${found.join(', ')}`);
    const all = [await messages(), readFileSync(join(claudeHome, found[0]), 'utf8')];
    for (const words of ['first message', 'second message', 'done mock-output', 'answered', 'third message']) {
      if (!all.every((where) => where.includes(`mock-reply:${words}`))) throw new Error(`the answer "${words}" is gone`);
    }
    return `one transcript, ${found[0]}`;
  });

  await step('CLIProxy, which no model needed, is not on the disk, and the settings of Windows are as before', async () => {
    const cliproxy = globSync('bin/cliproxy*', { cwd: home });
    if (cliproxy.length > 0) throw new Error(`found ${cliproxy.join(', ')}`);
    const after = registry();
    for (const [key, value] of Object.entries(before)) if (after[key] !== value) throw new Error(`${key} was:\n${value}\nand is:\n${after[key]}`);
    if (after['HKCU\\Software\\GitForWindows']) throw new Error('there is a key of Git for Windows');
  });

  await step('no page and no log says that something is missing', async () => {
    const { needed } = JSON.parse(await request('GET', '/api/cliproxy/status'));
    if (needed !== false) throw new Error(`the page says that CLIProxy is down (needed: ${needed})`);
    const places = [['/api/prerequisites', await request('GET', '/api/prerequisites?refresh=1')], ...logs().map((file) => [file, readFileSync(file, 'utf8')])];
    for (const complaint of ['missing required tools', 'auto-approve hook is not registered']) {
      const found = places.filter(([, content]) => content.toLowerCase().includes(complaint)).map(([place]) => place);
      if (found.length > 0) throw new Error(`"${complaint}" stands in ${found.join(', ')}`);
    }
    for (const [place, content] of places) {
      const [line] = procLines(content);
      if (line) throw new Error(`${place} names a path of Linux: ${line.slice(0, 500)}`);
    }
    // PAN-8335: a log without `/proc` says nothing while the memory is not read. This route reads it now.
    const { pressure } = JSON.parse(await request('GET', '/api/backend-restart-recovery'));
    if (!(pressure?.availableBytes > 0)) throw new Error(`the dashboard has no memory reading: ${JSON.stringify(pressure)}`);
    return `${places.length} places read, ${(pressure.availableBytes / 1024 ** 3).toFixed(1)} GiB of memory free`;
  });

  await step('Herdr and the agent live on after the app ends', async () => {
    // When the cut of the install came early, "Start Overdeck automatically?" can be open.
    const dialogs = windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialogs', 30_000, () => windowsOfApp(DIALOG).length === 0);
    const ended = await closeApp();
    if (pidsOf('claude.exe').length === 0) throw new Error('claude.exe ended with the app');
    return `${dialogs.map(({ title }) => `closed '${title}', `).join('')}${ended}`;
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
