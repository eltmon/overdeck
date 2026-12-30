/**
 * Seven questions about Herdr on Windows, asked of a real server (PAN-531).
 *
 *   node --import tsx scripts/windows/terminal-probe.mjs <herdr.exe> <claude.exe> <output folder>
 *
 * `<claude.exe>` is the compiled scripts/windows/stand-in-claude.ts. The probe
 * drives Overdeck's own Herdr modules, so an answer holds for them and not only
 * for Herdr. A question whose first way fails tries the fallback of the plan;
 * the probe exits 1 when both fail. docs/WINDOWS.md records the answers.
 *
 * It also runs on Linux and macOS, to work on the probe itself: there it uses a
 * throwaway home and never touches the user's Herdr sessions.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const windows = process.platform === 'win32';
const [herdr, claude, out] = process.argv.slice(2).map((path) => resolve(path));
if (!herdr || !claude || !out) throw new Error('usage: terminal-probe.mjs <herdr> <claude> <output folder>');
mkdirSync(out, { recursive: true });

// Started inside a Herdr pane, the probe must not reach that pane's server.
for (const key of Object.keys(process.env)) if (key.startsWith('HERDR_')) delete process.env[key];
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'od-')));
if (windows) {
  // Git Bash has to come from `default_shell` alone: a desktop app inherits neither its variables nor its tools.
  for (const key of ['MSYSTEM', 'SHELL']) delete process.env[key];
  process.env.PATH = process.env.PATH.split(';').filter((dir) => !/\\Git\\(?!cmd)/i.test(dir)).join(';');
} else {
  process.env.HOME = work;
  process.env.XDG_CONFIG_HOME = join(work, 'cfg');
}

const { Effect } = await import('effect');
const { HerdrApiClient } = await import('../../src/lib/terminal-backends/herdr-api.ts');
const { HerdrBackend, paneProcessLiveness, readHerdrPaneText } = await import('../../src/lib/terminal-backends/herdr.ts');
const { openAgentTab } = await import('../../src/lib/terminal-backends/herdr-agent-tab.ts');
const { readPaneShellPid } = await import('../../src/lib/terminal-backends/herdr-pane-shell.ts');
const { controlTerminal, observeTerminal, sizeHerdrTerminal } = await import('../../src/lib/terminal-backends/herdr-stream.ts');
const { pasteAndSubmitHerdrPane } = await import('../../src/lib/terminal-backends/herdr-submit.ts');

const session = 'od-probe';
const configHome = windows ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
const socket = join(configHome, 'herdr', 'sessions', session, 'herdr.sock');
const bash = windows ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '/bin/bash';
const ownConfig = join(work, 'own-config.toml');
const userConfig = join(configHome, 'herdr', 'config.toml');
const serverLog = join(out, 'herdr-server.log');
const standInLog = join(out, 'stand-in.log');
const configText = `[session]\nresume_agents_on_restore = false\n\n[terminal]\ndefault_shell = ${JSON.stringify(bash)}\n`;
writeFileSync(ownConfig, configText);
for (const log of [serverLog, standInLog]) writeFileSync(log, '');

let endpoint = windows ? `\\\\.\\pipe\\${socket}` : socket;
let api = new HerdrApiClient({ socketPath: endpoint });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const text = (error) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ');

/** The first truthy answer of `read`; throws what `what` names after `ms`. */
async function until(what, ms, read) {
  const deadline = Date.now() + ms;
  let last = '';
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      last = `: ${text(error)}`;
    }
    if (Date.now() > deadline) throw new Error(`${what} did not come within ${ms / 1000} s${last}`);
    await sleep(200);
  }
}

const answers = [];
/** Ask one question: `yes`, or `no` with the fallback that works, or a failed probe. */
async function ask(number, question, first, fallback) {
  const answer = { number, question, answer: 'yes', detail: '', ok: true };
  try {
    answer.detail = await first();
  } catch (error) {
    Object.assign(answer, { answer: 'no', detail: text(error) });
    try {
      answer.detail += ` | fallback works: ${await fallback()}`;
    } catch (second) {
      Object.assign(answer, { ok: false, detail: `${answer.detail} | fallback fails: ${text(second)}` });
    }
  }
  answers.push(answer);
  console.log(`${number}. ${answer.answer.padEnd(3)} ${question} (${answer.detail})`);
}
const notes = [];
const note = (line) => { notes.push(line); console.log(`note: ${line}`); };

// The program that starts the server and is then killed, as a dashboard can be.
const STARTER = `
const { spawn } = require('node:child_process');
const { openSync } = require('node:fs');
const [way, log, binary, ...args] = process.argv.slice(1);
const stdio = ['ignore', openSync(log, 'a'), openSync(log, 'a')];
const child = way === 'detached'
  ? spawn(binary, args, { detached: true, windowsHide: true, stdio })
  : spawn('cmd.exe', ['/d', '/c', 'start "" /b "' + binary + '" ' + args.join(' ')], { windowsVerbatimArguments: true, windowsHide: true, stdio });
child.unref();
setInterval(() => {}, 1000);
`;
function startServer(way, configPath) {
  const env = { ...process.env, ...(configPath ? { HERDR_CONFIG_PATH: configPath } : {}) };
  return spawn(process.execPath, ['-e', STARTER, way, serverLog, herdr, '--session', session, 'server'], { env, stdio: 'inherit' });
}
const ping = () => api.call('ping', {}, { timeoutMs: 2_000 });
const pingWithin = (ms) => until('an answer to ping', ms, ping);
async function stopServer() {
  await api.call('server.stop', {}).catch(() => {});
  await until('the end of the server', 15_000, () => ping().then(() => false, () => true));
}
/** What Node says when it opens `path`: `connected` or the error code. */
const connectAnswer = (path) => new Promise((done) => {
  const connection = createConnection(path);
  connection.once('connect', () => { connection.destroy(); done('connected'); });
  connection.once('error', (error) => done(error.code));
});

const sizes = [];
const sizeTerminal = async (terminalId, cols, rows) => {
  const outcome = await sizeHerdrTerminal(terminalId, cols, rows, { binary: herdr, session });
  sizes.push(`${cols}x${rows} ${outcome}`);
  return outcome;
};
const run = (effect) => Effect.runPromise(effect);
const screen = (paneId) => readHerdrPaneText(paneId, 200, 'visible', api);
const typeLine = (paneId, line) => api.call('pane.send_input', { pane_id: paneId, text: line, keys: ['enter'] });
const closePane = (paneId) => api.call('pane.close', { pane_id: paneId });
const starts = () => readFileSync(standInLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function workspace() {
  return run(new HerdrBackend(api).workspaceFor('PROBE-1', work));
}
async function openShell() {
  const { workspaceId } = await workspace();
  return openAgentTab(api, { workspaceId, cwd: work, env: {}, label: 'shell' }, sizeTerminal);
}
async function askShell() {
  const pane = await openShell();
  await typeLine(pane.pane_id, 'echo "system=$MSYSTEM bash=$(command -v bash) end"');
  const [, system, path] = await until('the answer of the shell', 20_000, async () => /system=(\S*) bash=(\S+) end/.exec((await screen(pane.pane_id)).replace(/\$MSYSTEM bash=\$/g, '')));
  if (windows && !system) throw new Error(`the shell is not Git Bash: bash=${path}`);
  return { pane, detail: `MSYSTEM=${system || '-'}, bash is ${path}` };
}

// How the launcher runs the stand-in. A fallback that is needed stays on for the later questions.
const launch = { jobControl: true, utf8: false, detection: 'required' };
let launched = 0;
/** Start the stand-in as `startAgent` starts Claude Code: a bash launcher typed into a new pane. */
async function startStandIn(flag, id) {
  launched += 1;
  const launcher = join(work, `launcher ${launched}.sh`);
  const command = `'${claude.replaceAll('\\', '/')}' ${flag} ${id}`;
  writeFileSync(launcher, [
    '#!/usr/bin/env bash',
    'sleep 1', // The setup work of a real launcher, which a late start needs `set -m` for (PAN-4564).
    ...(launch.utf8 ? ['chcp.com 65001 >/dev/null'] : []),
    ...(launch.jobControl ? ['set -m', command, 'exit $?'] : [`exec ${command}`]),
    '',
  ].join('\n'));
  const before = starts().length;
  const name = `od-probe-${launched}`;
  const ref = await run(new HerdrBackend(api, { detectTimeoutMs: 30_000, sizeTerminal }).startAgent(await workspace(), {
    name, cwd: work, argv: ['bash', launcher], env: { STAND_IN_LOG: standInLog },
    detection: launch.detection, tokens: { role: 'conversation', harness: 'claude-code' },
  }));
  const { pid } = await until('the start of the stand-in', 15_000, () => starts()[before]);
  return { paneId: ref.paneId, pid };
}

const id = randomUUID();
function transcript() {
  const root = join(homedir(), '.claude', 'projects');
  const files = readdirSync(root).map((folder) => join(root, folder, `${id}.jsonl`)).filter(existsSync);
  if (files.length !== 1) throw new Error(`${files.length} transcripts for the session`);
  return readFileSync(files[0], 'utf8');
}
async function sendMessage(paneId, message) {
  const outcome = await pasteAndSubmitHerdrPane(api, paneId, message);
  await until(`the answer to "${message}"`, 10_000, () => transcript().includes(`"fake-reply:${message}"`));
  return outcome;
}

/** Read `stream` until `wanted(frame, everything so far)` is true, for `ms` at most. */
async function frameOf(stream, what, wanted, ms = 15_000) {
  let seen = '';
  const timer = setTimeout(() => stream.close(), ms);
  try {
    for await (const frame of stream.frames) {
      if (frame.kind === 'exit') break;
      if ('data' in frame) seen += frame.data;
      if (wanted(frame, seen)) return frame;
    }
    throw new Error(`${what} ended without the frame, after ${JSON.stringify(seen.slice(-200))}`);
  } finally {
    clearTimeout(timer);
    stream.close();
  }
}

/** Attach with a new size, type `delay` ms after the first frame, and tell whether the output came back. */
async function typeThroughControl(terminalId, round, delay) {
  const control = controlTerminal(terminalId, { binary: herdr, session, cols: 100 + round, rows: 30 });
  const sum = 4_200 + round;
  let first = true;
  return frameOf(control, 'control', (_frame, all) => {
    if (first) setTimeout(() => control.write(`echo sum=$((${sum - 1}+1))\r`), delay);
    first = false;
    return all.includes(`sum=${sum}`);
  }, delay + 4_000).then(() => true, () => false);
}

let starter = startServer('detached', ownConfig);
let shell = null;
let agent = null;
try {
  await ask(1, 'Node connects to the pipe and gets an answer to ping', async () => {
    const { version, protocol } = await pingWithin(30_000);
    return `${endpoint}, Herdr ${version}, protocol ${protocol}, marker file ${existsSync(socket) ? 'exists' : 'is missing'}`;
  }, async () => {
    const { stdout } = spawnSync('powershell.exe', ['-NoProfile', '-Command', "[IO.Directory]::GetFiles('\\\\.\\pipe\\')"], { encoding: 'utf8' });
    const pipes = stdout.split(/\r?\n/).filter((pipe) => /herdr/i.test(pipe));
    console.log(`Herdr pipes: ${JSON.stringify(pipes)}`);
    for (const pipe of pipes) {
      api = new HerdrApiClient({ socketPath: pipe });
      if (await ping().then(() => true, () => false)) { endpoint = pipe; return pipe; }
    }
    throw new Error('no pipe answers');
  });

  await ask(5, 'The server lives on after the process that started it is killed', async () => {
    starter.kill('SIGKILL');
    await sleep(3_000);
    await pingWithin(5_000);
    return 'started detached, without a console window';
  }, async () => {
    starter = startServer('cmd', ownConfig);
    await pingWithin(30_000);
    starter.kill('SIGKILL');
    await sleep(3_000);
    await pingWithin(5_000);
    return 'started with cmd.exe /d /c start "" /b';
  });

  await ask(2, 'default_shell from the file in HERDR_CONFIG_PATH starts Git Bash', async () => {
    const answer = await askShell();
    shell = answer.pane;
    return answer.detail;
  }, async () => {
    await stopServer();
    if (existsSync(userConfig)) throw new Error(`${userConfig} exists, the probe does not change it`);
    mkdirSync(dirname(userConfig), { recursive: true });
    writeFileSync(userConfig, configText);
    starter = startServer('detached', undefined);
    await pingWithin(30_000);
    const answer = await askShell();
    shell = answer.pane;
    return `from the user's file, ${answer.detail}`;
  });

  await ask(3, 'Herdr detects the stand-in as claude behind a bash launcher with set -m', async () => {
    agent = await startStandIn('--session-id', id);
    return 'set -m';
  }, async () => {
    launch.jobControl = false;
    const withExec = await startStandIn('--session-id', id).catch((error) => { console.log(text(error)); return null; });
    if (withExec) { agent = withExec; return 'exec, without set -m'; }
    launch.detection = 'not-required';
    agent = await startStandIn('--session-id', id);
    return 'not detected; the pane is bound without detection';
  });

  const promptOnScreen = () => until('❯', 10_000, async () => (await screen(agent.paneId)).includes('❯'));
  await ask(4, 'pane.read returns the ❯ of the stand-in', async () => {
    await promptOnScreen();
    return 'as it is';
  }, async () => {
    launch.utf8 = true;
    if (agent) await closePane(agent.paneId);
    agent = await startStandIn('--session-id', id);
    await promptOnScreen();
    return 'after chcp.com 65001';
  });

  await ask(6, 'terminal session observe and control give the frames that herdr-stream.ts reads', async () => {
    const observe = observeTerminal(shell.terminal_id, { binary: herdr, session, cols: 100, rows: 30 });
    const seen = await frameOf(observe, 'observe', (frame) => frame.kind === 'snapshot');
    // Every attach resizes the pane, and input typed in that moment can get lost: measure both.
    const came = { atOnce: 0, settled: 0 };
    for (let round = 1; round <= 8; round += 1) {
      const settled = round % 2 === 0;
      if (await typeThroughControl(shell.terminal_id, round, settled ? 1_000 : 0)) came[settled ? 'settled' : 'atOnce'] += 1;
    }
    const detail = `observe: ${seen.kind} ${seen.cols}x${seen.rows}; control: input typed at once came back ${came.atOnce} of 4 times, input typed after 1 s ${came.settled} of 4 times`;
    if (came.settled < 4) throw new Error(detail);
    return detail;
  }, async () => 'none needed: the conversation view does not use them, #8132 owns the live terminal');

  await ask('stand-in', 'answers a message that Overdeck submits, and --resume continues its transcript', async () => {
    const version = spawnSync(claude, ['--version'], { encoding: 'utf8' }).stdout.trim();
    if (!/^2\.\d+\.\d+ \(Claude Code\)$/.test(version)) throw new Error(`--version printed ${JSON.stringify(version)}`);
    note(`submit: ${await sendMessage(agent.paneId, 'first message')}; foreground process of the pane: ${await paneProcessLiveness(agent.paneId, api)}`);
    const before = transcript();
    const second = await startStandIn('--resume', id);
    await sendMessage(second.paneId, 'second message');
    if (!transcript().startsWith(before)) throw new Error('the transcript was not continued');
    await closePane(second.paneId);
    return version;
  }, async () => { throw new Error('there is none'); });

  await ask(7, 'Closing the pane ends the stand-in', async () => {
    const shellPid = await readPaneShellPid(agent.paneId, api);
    agent.shellPid = shellPid;
    if (!alive(agent.pid)) throw new Error('the stand-in ended before its pane was closed');
    await closePane(agent.paneId);
    await until(`the end of process ${agent.pid}`, 10_000, () => !alive(agent.pid));
    return `process ${agent.pid} below shell ${shellPid}`;
  }, async () => {
    agent = await startStandIn('--resume', id);
    const shellPid = await readPaneShellPid(agent.paneId, api);
    spawnSync('taskkill', ['/T', '/F', '/PID', String(shellPid)]);
    await until(`the end of process ${agent.pid}`, 10_000, () => !alive(agent.pid));
    return 'taskkill /T /F on the shell of the pane';
  });

  note(`terminal sizes: ${sizes.join(', ')}`);
  note(`a pipe without a server: ${await connectAnswer(`${endpoint}-none`)}`);
  await stopServer();
  note(`the pipe after the server stopped: ${await connectAnswer(endpoint)}, marker file ${existsSync(socket) ? 'stays' : 'is gone'}`);
} finally {
  starter.kill('SIGKILL');
  await stopServer().catch((error) => console.log(`could not stop the probe's server: ${text(error)}`));
}

answers.sort((a, b) => (Number(a.number) || 8) - (Number(b.number) || 8));
const table = ['| | Question | Answer | Detail |', '| --- | --- | --- | --- |',
  ...answers.map((row) => `| ${row.number} | ${row.question} | ${row.answer}${row.ok ? '' : ', and no fallback works'} | ${row.detail.replaceAll('|', '/')} |`),
  '', ...notes.map((line) => `- ${line}`), ''].join('\n');
writeFileSync(join(out, 'answers.md'), table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
const failed = answers.filter((row) => !row.ok);
if (failed.length > 0) {
  console.log(`--- Herdr server log\n${readFileSync(serverLog, 'utf8').slice(-8_000)}`);
  console.log(`FAILED: ${failed.map((row) => row.number).join(', ')}`);
}
process.exit(failed.length > 0 ? 1 : 0);
