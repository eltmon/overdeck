#!/usr/bin/env node
/**
 * PAN-8321: a whole conversation with the real `agy` of Google, from the one button of a new user to a
 * resume. Only Google's API behind it is a stand-in (`stand-in-gemini.mjs`), so no account is used.
 *
 * Usage: node trial.mjs <folder with @overdeck/core installed> <output folder> [<folder with cert.pem and key.pem>]
 * The third one is for the container on Linux: see `startStandInTokens`.
 *
 * PAN-8317: the sign-in also runs without a window, and ends when the page says so.
 *
 * The workflow google-conversation.yml bundles this file with `bun build` and runs it on Linux (in a
 * container without a keyring), macOS and Windows. It starts the dashboard of the package as the desktop
 * app does, with a new home folder, and then talks to it through the routes that the page uses. A step
 * that fails ends the script with exit code 1; the output folder then holds the logs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, cpSync, existsSync, globSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';

const [packageFolder, out, tls] = process.argv.slice(2).map((path) => resolve(path));
const server = packageFolder && join(packageFolder, 'node_modules', '@overdeck', 'core', 'dist', 'dashboard', 'server.js');
const WINDOWS = process.platform === 'win32';
const LINUX = process.platform === 'linux';
if (!server || !out || !existsSync(server) || LINUX !== Boolean(tls)) {
  console.error('Usage: node trial.mjs <folder with @overdeck/core installed> <output folder> [<folder with cert.pem and key.pem>, on Linux only]');
  process.exit(1);
}

// A short path: macOS allows 104 characters for a socket.
const home = join(homedir(), 'gtrial');
if (existsSync(home)) {
  console.error(`${home} is already there: this script is for a new home folder.`);
  process.exit(1);
}
const overdeckHome = join(home, '.overdeck');
const appData = join(home, 'AppData');
mkdirSync(out, { recursive: true });
for (const folder of [overdeckHome, ...(WINDOWS ? [join(appData, 'Roaming'), join(appData, 'Local')] : [])]) mkdirSync(folder, { recursive: true });

const { QUESTION, COMMAND_FILE, startStandInGemini, startStandInTokens } = await import('./stand-in-gemini.mjs');
const gemini = await startStandInGemini(0, (answer) => appendFileSync(join(out, 'gemini.jsonl'), `${JSON.stringify(answer)}\n`));
if (LINUX) await startStandInTokens(tls);

const PORT = 3021;
const ORIGIN = `http://127.0.0.1:${PORT}`;
// Before the modules of Overdeck are loaded, so that they look into the new home too.
Object.assign(process.env, { HOME: home, USERPROFILE: home, ...(WINDOWS ? { APPDATA: join(appData, 'Roaming'), LOCALAPPDATA: join(appData, 'Local') } : {}) });
// ensureHerdr and the first install do nothing when CI is set. The others would point to another home or sign-in.
for (const name of ['CI', 'OVERDECK_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete process.env[name];
const { HerdrApiClient } = await import('../../src/lib/terminal-backends/herdr-api.ts');
const { readHerdrPaneText } = await import('../../src/lib/terminal-backends/herdr.ts');
const { acpTranscriptPath } = await import('../../src/lib/runtimes/storage/acp.ts');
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
      if (error instanceof Final) throw error;
      last = `: ${text(error)}`;
    }
    if (Date.now() > deadline) throw new Error(`${what} did not come within ${ms / 1000} s${last}`);
    await sleep(500);
  }
}
/** An error that waiting does not cure. */
class Final extends Error {}

async function step(name, action) {
  const detail = await action().catch((error) => { throw new Error(`${name}: ${text(error)}`); });
  console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s] ok  ${name}${detail ? ` (${detail})` : ''}`);
}

async function request(method, path, body, ms = 120_000) {
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      // The page sends both. Without the second one the start counts as one by a script, and does not wait.
      origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      'x-overdeck-internal-token': readFileSync(join(overdeckHome, 'internal-token'), 'utf8').trim(),
      connection: 'close',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(ms),
  });
  const answer = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status} ${answer.slice(0, 1_000)}`);
  return answer;
}
const ask = async (...args) => JSON.parse(await request(...args));

let name = '';
const conversation = (action) => `/api/conversations/${encodeURIComponent(name)}/${action}`;
const row = async () => {
  const answer = await ask('GET', '/api/conversations');
  return (Array.isArray(answer) ? answer : answer.conversations).find((conv) => conv.name === name);
};
const messages = () => request('GET', conversation('messages'));
const reply = (words, ms = 120_000) => until(`the answer "mock-reply:${words}"`, ms, async () => (await messages()).includes(`mock-reply:${words}`));
const say = (message) => request('POST', conversation('message'), { message });
const sessionId = () => readFileSync(join(overdeckHome, 'agents', `conv-${name}`, 'acp-session-id'), 'utf8').trim();

/** Every answer of the stand-in that the host wrote into the transcript, in order. */
const answers = () => readFileSync(acpTranscriptPath(`conv-${name}`), 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line)).filter(({ role }) => role === 'assistant').map(({ content }) => String(content)).join('\n');
/** The stand-in answers each new message once, so two of the same answer mean that a message went out twice. */
function answeredOnce(words) {
  const count = answers().split(`mock-reply:${words}`).length - 1;
  if (count !== 1) throw new Error(`"${words}" was answered ${count} times`);
}

/** The process ids of every running agy. */
function agyProcesses() {
  if (WINDOWS) {
    const { stdout } = spawnSync('tasklist', ['/FI', 'IMAGENAME eq agy.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return [...stdout.matchAll(/^"[^"]+","(\d+)"/gm)].map((match) => match[1]);
  }
  if (LINUX) { // The container has no `ps`.
    return readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
      try { return basename(readlinkSync(`/proc/${pid}/exe`)).replace(' (deleted)', '') === 'agy'; } catch { return false; }
    });
  }
  return spawnSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).stdout.split('\n')
    .map((line) => line.trim().split(/\s+/)).filter(([, command]) => command && basename(command) === 'agy').map(([pid]) => pid);
}

/** The programs that show a terminal on the screen now, as `<process id> <name> <title>`. */
function terminalWindows() {
  if (LINUX) return []; // The container has no screen, and no `ps`.
  if (!WINDOWS) return spawnSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).stdout.split('\n').map((line) => line.trim()).filter((line) => /\/(Terminal|iTerm2?)$/.test(line));
  const { status, stdout, stderr } = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { "$($_.Id) $($_.ProcessName) $($_.MainWindowTitle)" }'], { encoding: 'utf8', windowsHide: true });
  if (status !== 0) throw new Error(`PowerShell could not look at the windows: ${stderr}`);
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^\d+ (conhost|OpenConsole|WindowsTerminal|cmd|bash|mintty|herdr|agy)\b/i.test(line));
}

/** What an installer could change for the whole computer. */
const registry = () => (WINDOWS ? ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'] : [])
  .map((key) => spawnSync('reg.exe', ['query', key, '/s'], { encoding: 'utf8' }).stdout.trim()).join('\n');

const program = WINDOWS ? 'agy.exe' : 'agy';
const agy = join(home, '.local', 'bin', program);
const ownTmux = join(overdeckHome, 'tools', 'bin', 'tmux');
const tmux = (...args) => spawnSync(existsSync(ownTmux) ? ownTmux : 'tmux', ['-L', 'overdeck', ...args], { encoding: 'utf8' });

/** The text of the terminal that the sign-in button opened. */
async function terminalText(sessionName) {
  if (!WINDOWS) return tmux('capture-pane', '-p', '-J', '-S', '-200', '-t', `=${sessionName}:`).stdout ?? '';
  return readHerdrPaneText(await paneOf(sessionName), 200, 'recent', herdr);
}
async function paneOf(sessionName) {
  const { snapshot } = await herdr.call('session.snapshot', {});
  const pane = snapshot.panes.find(({ tokens }) => tokens?.dashboardTerminal === sessionName)?.pane_id;
  if (!pane) throw new Error(`no pane belongs to ${sessionName}`);
  return pane;
}
async function closeTerminal(sessionName) {
  if (WINDOWS) await herdr.call('pane.close', { pane_id: await paneOf(sessionName) });
  else tmux('kill-session', '-t', `=${sessionName}`);
}

const serverLog = join(out, 'dashboard.log');
/** Print what explains a failure, and keep it in the output folder. */
async function keepEvidence() {
  for (const file of globSync(['.overdeck/logs/**/*.log', '.overdeck/agents/*/*', '.overdeck/conversations/*/launcher.sh', '.overdeck/config.yaml'], { cwd: home })) {
    // The internal token and the token of the host open nothing after this run, but a log needs neither.
    if (!/token/.test(basename(file))) cpSync(join(home, file), join(out, 'home', file), { recursive: true });
  }
  let panes = '';
  try {
    for (const { pane_id } of (await herdr.call('session.snapshot', {})).snapshot.panes) {
      panes += `--- pane ${pane_id}\n${await readHerdrPaneText(pane_id, 200, 'recent', herdr).catch(text)}\n`;
    }
  } catch (error) {
    panes += `Herdr gave no panes: ${text(error)}\n`;
  }
  writeFileSync(join(out, 'panes.txt'), panes);
  if (name) console.log(`--- the row\n${JSON.stringify(await row().catch(text)).slice(0, 3_000)}`);
  console.log(`${panes}--- dashboard log (end)\n${readFileSync(serverLog, 'utf8').slice(-15_000)}`);
}

let dashboard;
const before = registry();
// The runner itself can show a terminal.
const windowsBefore = new Set(terminalWindows().map((line) => line.split(' ')[0]));
try {
  await step('a new home without agy', async () => {
    const found = [...process.env.PATH.split(delimiter).map((folder) => join(folder, program)), agy].filter((path) => existsSync(path));
    if (found.length > 0) throw new Error(`agy is already there: ${found.join(', ')}`);
    // The switch that the user turns on under Settings → Providers → Google.
    writeFileSync(join(overdeckHome, 'config.yaml'), 'models:\n  providers:\n    google:\n      enabled: true\n');
  });

  await step('the dashboard answers', async () => {
    const log = openSync(serverLog, 'a');
    dashboard = spawn(process.execPath, [server], {
      cwd: home,
      env: {
        ...process.env,
        // apps/desktop/src/server.ts
        OVERDECK_MODE: 'desktop', OVERDECK_NO_BROWSER: '1', API_PORT: String(PORT), OVERDECK_PORT: String(PORT), DASHBOARD_URL: ORIGIN,
        // Herdr hands both on to its panes, and so to agy.
        GOOGLE_GEMINI_BASE_URL: gemini.url, AGY_CLI_DISABLE_AUTO_UPDATE: '1',
        ...(LINUX ? { SSL_CERT_FILE: join(tls, 'cert.pem') } : {}),
      },
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    let ended;
    dashboard.on('error', (error) => { ended = text(error); });
    dashboard.on('exit', (code) => { ended = `it ended with ${code}`; });
    await until('the health route', 240_000, async () => {
      if (ended) throw new Final(ended);
      return (await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(5_000) })).ok;
    });
  });

  await step('one request installs agy, and it says its version', async () => {
    const report = async () => (await ask('GET', '/api/prereqs/installs')).targets.agy;
    const { block, job } = await report();
    if (block || job.state !== 'idle') throw new Error(JSON.stringify({ block, job }));
    await request('POST', '/api/prereqs/installs/agy');
    await until('the end of the install', 5 * 60_000, async () => {
      const { job: now } = await report();
      if (now.state === 'failed') throw new Final(JSON.stringify(now));
      return now.state === 'succeeded';
    });
    const { status, stdout, stderr } = spawnSync(agy, ['--version'], { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' } });
    const [, ...version] = (/(\d+)\.(\d+)\.(\d+)/.exec(stdout) ?? []).map(Number);
    const pinned = [1, 6, 7];
    const at = version.findIndex((part, index) => part !== pinned[index]);
    if (status !== 0 || version.length !== 3 || (at >= 0 && version[at] < pinned[at])) throw new Error(`${agy} --version ended with ${status}: ${stdout}${stderr}`);
    return version.join('.');
  });

  if (LINUX) {
    // Before there is a conversation, which would start with the made-up sign-in.
    await step('without a keyring, the sign-in counts when its file is in the data folder, and not without it', async () => {
      const signedIn = async () => (await ask('GET', '/api/settings/antigravity-auth')).signedIn;
      if (await signedIn()) throw new Error('signed in before there was a sign-in');
      const folder = join(overdeckHome, 'antigravity', 'antigravity-cli');
      const file = join(folder, 'antigravity-oauth-token');
      mkdirSync(folder, { recursive: true });
      const madeUp = 'made-up';
      writeFileSync(file, JSON.stringify({ token: { access_token: madeUp, refresh_token: madeUp, token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' }, auth_method: 'consumer' }), { mode: 0o600 });
      const withFile = await signedIn();
      rmSync(file);
      if (!withFile) throw new Error('not signed in with the file');
      if (await signedIn()) throw new Error('still signed in after the file was deleted');
    });
  }

  /** Wait until the row keeps its message and offers this action. */
  const waitsFor = (what, ms, matches) => until(what, ms, async () => {
    const { startWait, spawnError } = await row();
    if (spawnError || startWait?.state === 'failed') throw new Final(JSON.stringify({ startWait, spawnError }));
    if (startWait && matches(startWait)) return `"${startWait.line}"`;
    throw new Error(JSON.stringify(startWait));
  });

  await step('a first message waits for the sign-in', async () => {
    const created = await ask('POST', '/api/conversations', { message: 'first message', model: 'gemini-4-carbon', harness: 'antigravity' });
    name = created.name;
    if (!name) throw new Error(`no name in ${JSON.stringify(created).slice(0, 500)}`);
    // The dashboard may still get Git, tmux and Herdr.
    return waitsFor('"Sign in with Google"', 6 * 60_000, ({ action }) => action?.kind === 'sign-in' && action.terminal === 'agy' && action.label === 'Sign in with Google');
  });

  await step("the sign-in button opens a terminal with Google's address", async () => {
    const { sessionName } = await ask('POST', '/api/prereqs/terminals/agy');
    const address = await until('an address at accounts.google.com', 90_000, async () => {
      const shown = (await terminalText(sessionName)).replace(/\s+/g, '');
      const found = /https:\/\/accounts\.google\.com\/[\w/.-]*/.exec(shown)?.[0];
      if (!found) throw new Error(`the terminal shows ${JSON.stringify(shown.slice(-500))}`);
      return found;
    });
    await closeTerminal(sessionName);
    // While agy waits for the browser it ignores the end of its terminal, so that a sign-in can still be
    // finished there. Nobody finishes this one, and the steps below count the running agy.
    await sleep(3_000);
    const waiting = agyProcesses();
    for (const pid of waiting) process.kill(Number(pid));
    await until('the end of the login', 20_000, () => agyProcesses().length === 0);
    return `${address}${waiting.length > 0 ? '; the login still waited for the browser' : ''}`;
  });

  await step(LINUX ? 'without a screen the sign-in gives a link for a code, and ends when the page stops it' : 'the same login runs without a window, and ends when the page stops it', async () => {
    const signIn = (body) => ask(body ? 'POST' : 'GET', '/api/sign-in/agy', body);
    const first = await signIn({ do: 'open' });
    if (first.way !== (LINUX ? 'paste' : 'browser')) throw new Error(JSON.stringify(first));
    await until('the login of agy', 60_000, () => agyProcesses().length > 0);
    // Only a person may send the code (PAN-8447), and this script is none, so it stops at the link.
    if (LINUX) await until('the link of Google', 30_000, async () => (await signIn()).run?.page);
    // The page is told "asks" after two reads of a line that Overdeck does not know, or 15 s without an address.
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(1_000)) {
      const { run } = await signIn();
      const page = LINUX ? run?.page && new URL(run.page.address).origin === 'https://accounts.google.com' && run.page.code === null : run?.page === null;
      if (run?.state !== 'open' || !page || run.codeSent) throw new Error(`the sign-in is ${JSON.stringify(run)}`);
    }
    const opened = terminalWindows().filter((line) => !windowsBefore.has(line.split(' ')[0]));
    if (opened.length > 0) throw new Error(`a window opened: ${opened.join(', ')}`);
    const { run } = await signIn({ do: 'stop' });
    if (run) throw new Error(`after the stop it is ${JSON.stringify(run)}`);
    await until('the end of agy', 20_000, () => agyProcesses().length === 0);
    return `${windowsBefore.size} terminal windows were there before the start`;
  });

  await step('with a key instead of an account, the kept message goes out once and is answered', async () => {
    const settings = await ask('GET', '/api/settings');
    await request('PUT', '/api/settings', { ...settings, api_keys: { ...settings.api_keys, google: 'stand-in' } });
    const { ready, method } = await ask('PUT', '/api/settings/antigravity-auth/mode', { mode: 'api-key' });
    if (!ready || method !== 'gemini-api-key') throw new Error(JSON.stringify({ ready, method }));
    await reply('first message', 4 * 60_000);
    const { startWait, spawnError } = await row();
    if (startWait || spawnError) throw new Error(`the row still says ${JSON.stringify({ startWait, spawnError })}`);
    answeredOnce('first message');
  });
  const session = sessionId();

  await step('it answers a second message', async () => {
    await say('second message');
    await reply('second message');
    answeredOnce('second message');
  });

  await step('a command writes its file', async () => {
    const { cwd } = await row();
    await say('run a command please');
    await until(COMMAND_FILE, 90_000, () => existsSync(join(cwd, COMMAND_FILE)));
    await reply('answered');
    return join(cwd, COMMAND_FILE);
  });

  await step('agy asks a question, and the answer of the user reaches it', async () => {
    await say('ask me something');
    await until('the question as text', 90_000, async () => {
      const shown = await messages();
      return [QUESTION, 'Red', 'Blue'].every((words) => shown.includes(words));
    });
    await say('Blue');
    await until('"A1: Blue" at the stand-in', 90_000, () => gemini.received.some(({ body }) => JSON.stringify(body.contents ?? []).includes('A1: Blue')));
    await reply('answered A1: Blue');
  });

  await step('stop leaves no agy', async () => {
    if (agyProcesses().length === 0) throw new Error('no agy runs before the stop');
    await request('POST', conversation('stop'));
    await until('the end of agy', 20_000, () => agyProcesses().length === 0);
  });

  await step('resume continues the same session with all answers', async () => {
    await request('POST', conversation('resume'), {}, 120_000);
    await until('the active conversation in the list', 60_000, async () => (await row()).status === 'active');
    await say('third message');
    await reply('third message');
    if (sessionId() !== session) throw new Error(`the session was ${session} and is ${sessionId()}`);
    answeredOnce('third message');
    const shown = await messages();
    for (const words of ['first message', 'second message', 'answered', 'answered A1: Blue']) {
      if (!shown.includes(`mock-reply:${words}`)) throw new Error(`the answer "${words}" is gone`);
    }
    // agy itself remembers the conversation, not only Overdeck.
    const last = gemini.received.filter(({ body }) => body.tools?.length).at(-1);
    if (!JSON.stringify(last.body.contents).includes('mock-reply:first message')) throw new Error('agy does not know the first message any more');
    return session;
  });

  if (WINDOWS) {
    await step('the environment in the registry is as before', async () => {
      const after = registry();
      if (after !== before) throw new Error(`it was:\n${before}\nand is:\n${after}`);
    });
  }
} catch (error) {
  console.log(`FAILED  ${text(error)}`);
  console.log(`::error title=${process.platform}::${text(error).slice(0, 500)}`);
  process.exitCode = 1;
  await keepEvidence();
} finally {
  dashboard?.kill();
  if (!WINDOWS) tmux('kill-server');
  await herdr.call('server.stop', {}).catch(() => {});
}
process.exit();
