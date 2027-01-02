/**
 * What the trials of the packed Windows app share (PAN-8322): `first-conversation.mjs` with Claude Code and
 * `codex-conversation.mjs` with Codex. They are two scripts, because each needs a computer where
 * neither agent is installed.
 *
 * Usage of both: node <script> <Overdeck.exe> <output folder>
 *
 * Importing this file checks these arguments. `visible-windows.ps1` must lie beside the bundled script.
 * The app is started as a user does, and then a trial talks to it only through the routes that the window uses.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const [app, out] = process.argv.slice(2).map((path) => resolve(path));
if (!app || !out || !existsSync(app)) {
  console.error(`Usage: node ${basename(process.argv[1])} <Overdeck.exe> <output folder>`);
  process.exit(1);
}
export const home = join(homedir(), '.overdeck');
if (['config.yaml', 'projects.yaml', 'internal-token'].some((name) => existsSync(join(home, name)))) {
  console.error(`Overdeck is already set up in ${home}: this script is for a computer without it.`);
  process.exit(1);
}
mkdirSync(out, { recursive: true });

const { procLines } = await import('./log-check.mjs');
const { HerdrApiClient } = await import('../../src/lib/terminal-backends/herdr-api.ts');
export const { readHerdrPaneText } = await import('../../src/lib/terminal-backends/herdr.ts');
const { herdrSessionName } = await import('../../src/lib/terminal-backends/select.ts');

export const ORIGIN = 'http://127.0.0.1:7825';
export const appLog = join(out, 'app.log');
const herdrLog = join(home, 'logs', `herdr-${herdrSessionName()}.log`);
export const tools = join(home, 'tools');
export const tool = (...inner) => join(tools, 'bin', ...inner);
const windowsLog = join(out, 'windows.jsonl');
export const herdr = new HerdrApiClient();
const started = Date.now();
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const text = (error) => (error instanceof Error ? `${error.message}${error.cause ? ` (${error.cause})` : ''}` : String(error)).replace(/\s+/g, ' ');

/** The first truthy answer of `read`; throws what `what` names after `ms`. */
export async function until(what, ms, read) {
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

export async function step(name, action) {
  const detail = await action().catch((error) => { throw new Error(`${name}: ${text(error)}`); });
  console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s] ok  ${name}${detail ? ` (${detail})` : ''}`);
}

/** The process ids of every running program with this file name. */
export function pidsOf(image) {
  const { stdout } = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  return [...stdout.matchAll(/^"[^"]+","(\d+)"/gm)].map((match) => Number(match[1]));
}

/** Without the first command, PowerShell prints the `ö` of the user's folder in an old character set. */
export const powershell = (command) => spawnSync('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); ${command}`], { encoding: 'utf8', windowsHide: true }).stdout.trim();

/** The class of a native dialog, and of the window of the app. Edge has windows of the second class too. */
export const DIALOG = '#32770';
export const APP_WINDOW = 'Chrome_WidgetWin_1';

/**
 * Every visible top-level window of the app with this class: its title and whether it is enabled. With
 * `close`, each one also gets a close request (WM_CLOSE), and `posted` is the time of that request.
 * .NET's `CloseMainWindow` cannot do this: it sends nothing to a window that a dialog has disabled.
 */
export function windowsOfApp(windowClass, { close = false } = {}) {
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

/** The settings of Windows before the app starts. */
const registryBefore = registry();

const visibleWindows = () => (existsSync(windowsLog) ? readFileSync(windowsLog, 'utf8') : '')
  .split(/\r?\n/).slice(0, -1).map((line) => JSON.parse(line));

/** The windows of a tool of Overdeck, or of a terminal, that opened after the start of the script. */
const toolWindows = () => visibleWindows().filter(({ before: old, path, name }) => old === false &&
  ([tools, join(homedir(), '.local')].some((folder) => path?.toLowerCase().startsWith(folder.toLowerCase())) || /^(conhost|OpenConsole|WindowsTerminal)$/i.test(name ?? '')));

/** What the window sends with each request. Without the second one the start counts as one by a script, and does not wait. */
export const ownHeaders = () => ({
  origin: ORIGIN, 'sec-fetch-site': 'same-origin',
  'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(),
});

/** The answer to a request; `body` is sent as JSON, or as it is when it is a form. */
export async function ask(method, path, body, ms = 120_000) {
  const form = body instanceof FormData;
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      ...ownHeaders(), ...(form ? {} : { 'content-type': 'application/json' }),
      // PowerShell blocks this script for seconds, and the server ends an idle connection after five.
      connection: 'close',
    },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(ms),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status} ${(await response.text()).slice(0, 1_000)}`);
  return response;
}
export const request = async (...args) => (await ask(...args)).text();

/** The conversation of the trial; `followConversation` names it. */
export let name = '';
export function followConversation(created) {
  name = created.name;
  if (!name) throw new Error(`no name in ${JSON.stringify(created).slice(0, 500)}`);
}
export const conversation = (action) => `/api/conversations/${encodeURIComponent(name)}/${action}`;
export const messages = () => request('GET', conversation('messages'));
/** Wait until the message route returns this answer of the stand-in API. */
export const reply = (words, ms = 90_000) => until(`the answer "mock-reply:${words}"`, ms, async () => (await messages()).includes(`mock-reply:${words}`));
export const say = (message) => request('POST', conversation('message'), { message });
export const row = async () => JSON.parse(await request('GET', '/api/conversations')).find((conv) => conv.name === name);
/** Wait until the row keeps its message and says one of these lines. */
export const waitsFor = (lines, ms) => until(`the row that says ${lines}`, ms, async () => {
  const { startWait, spawnError } = await row();
  if (spawnError || startWait?.state === 'failed') throw new Error(JSON.stringify({ startWait, spawnError }));
  return startWait && lines.test(startWait.line) && `"${startWait.line}"${startWait.action ? `, ${JSON.stringify(startWait.action)}` : ''}`;
});
/** Every log of Overdeck, and the output of the app. */
const logs = () => [appLog, ...globSync('logs/**/*.log', { cwd: home }).map((file) => join(home, file))].filter((file) => existsSync(file));

export const startApp = async () => {
  // ensureHerdr does nothing when CI is set. The other names come from a Git Bash that may have started this script.
  const { CI, MSYSTEM, SHELL, ...env } = process.env;
  const log = openSync(appLog, 'a');
  spawn(app, [], { env, stdio: ['ignore', log, log] }).on('error', (error) => console.log(`the app: ${text(error)}`));
  await until('the health route', 240_000, async () => (await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(5_000) })).ok);
};

/** Ask the window of the app to close. The app has to end within 10 s, and Herdr has to live on. */
export async function closeApp() {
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

let windowWatch;
/** Record every window from now on. */
export async function watchWindows() {
  windowWatch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dirname(process.argv[1]), 'visible-windows.ps1'), windowsLog],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  await until('the first look at the windows', 60_000, () => visibleWindows().some(({ ready }) => ready));
  return `${visibleWindows().length - 1} before the start`;
}

/** None of these programs may be on PATH, and no Git for Windows on the computer. */
export function withoutPrograms(commands) {
  for (const command of commands) {
    const { status, stdout } = spawnSync('where.exe', [command], { encoding: 'utf8' });
    if (status === 0) throw new Error(`${command} is already on this computer: ${stdout}`);
  }
  if (existsSync(join(process.env.ProgramFiles, 'Git'))) throw new Error('Git for Windows is already on this computer');
}

/** What the page names while it installs, with the size. Each install names its tools only until it ends. */
const named = {};
async function readToolJobs() {
  const { targets } = JSON.parse(await request('GET', '/api/prereqs/installs'));
  const both = [targets.tools.job, targets.herdr.job];
  for (const { missing } of both) for (const label of missing?.names ?? []) named[label] = missing.bytes;
  return both;
}

/** The page names the tools with their size. Right after the start, because a quick install is soon over. */
export async function toolsNamed() {
  const all = ['Node.js', 'Git', 'Herdr'];
  await until('the names of the tools', 60_000, async () => { await readToolJobs(); return all.every((label) => named[label] > 0); })
    .catch((error) => { throw new Error(`${text(error)}; the page could name only: ${JSON.stringify(named)}`); });
  return `${all.map((label) => `${label} ${(named[label] / 1e6).toFixed(0)} MB`).join(', ')}; the first two are one download job`;
}

/** The app gets its tools by itself. */
export async function toolsArrive() {
  const jobs = await until('the end of both installs', 8 * 60_000, async () => {
    const both = await readToolJobs();
    return (both.some(({ state }) => state === 'failed') || both.every(({ state }) => state === 'succeeded')) && both;
  });
  for (const job of jobs) if (job.state !== 'succeeded') throw new Error(JSON.stringify(jobs));
}

/** The login of this program runs without a window, asks nothing, and ends when the page stops it (PAN-8317). */
export async function signInWithoutWindow(program) {
  const image = `${program}.exe`;
  const signIn = async (body) => JSON.parse(await request(body ? 'POST' : 'GET', `/api/sign-in/${program}`, body));
  const others = new Set(pidsOf(image));
  const own = () => pidsOf(image).filter((pid) => !others.has(pid));
  const first = await signIn({ do: 'open' });
  if (first.way !== 'browser') throw new Error(JSON.stringify(first));
  await until(`the login of ${image}`, 60_000, () => own().length > 0);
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
}

/** Of all windows since `watchWindows`, none belongs to a tool. */
export function noToolWindow() {
  windowWatch.kill();
  const opened = visibleWindows().filter((window) => window.before === false);
  if (toolWindows().length > 0) throw new Error(JSON.stringify(toolWindows()));
  if (!opened.some(({ name }) => name === basename(app, '.exe'))) throw new Error(`the window of the app itself was not seen, so this proves nothing: ${JSON.stringify(opened)}`);
  return `opened: ${opened.map(({ name, title }) => `${name} '${title}'`).join(', ')}`;
}

export function windowsAsBefore() {
  const cliproxy = globSync('bin/cliproxy*', { cwd: home });
  if (cliproxy.length > 0) throw new Error(`found ${cliproxy.join(', ')}`);
  const after = registry();
  for (const [key, value] of Object.entries(registryBefore)) if (after[key] !== value) throw new Error(`${key} was:\n${value}\nand is:\n${after[key]}`);
  if (after['HKCU\\Software\\GitForWindows']) throw new Error('there is a key of Git for Windows');
}

export async function nothingMissing() {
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
}

/** Print what explains a failure, and keep it in the output folder. */
async function keepEvidence(more) {
  for (const path of [herdrLog, join(home, 'herdr', 'config.toml'), ...more, ...logs(), ...globSync('conversations/*/launcher.sh', { cwd: home }).map((file) => join(home, file))]) {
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

/** Run the steps, then end the app and Herdr and exit. `evidence` names more files that explain a failure. */
export async function trial(steps, evidence = () => []) {
  try {
    await steps();
  } catch (error) {
    console.log(`FAILED  ${text(error)}`);
    process.exitCode = 1;
    await keepEvidence(evidence());
  } finally {
    windowWatch?.kill();
    // Without /T: the tree of the app includes the Herdr server.
    spawnSync('taskkill', ['/F', '/IM', basename(app)]);
    await herdr.call('server.stop', {}).catch(() => {});
  }
  process.exit();
}
