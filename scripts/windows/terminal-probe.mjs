/**
 * Ten questions about Herdr and Git Bash on Windows, asked of a real server (PAN-531, PAN-8132, PAN-8321).
 *
 *   node --import tsx scripts/windows/terminal-probe.mjs <herdr.exe> <claude.exe> <output folder>
 *
 * `<claude.exe>` is the compiled scripts/windows/stand-in-claude.ts. The probe
 * drives Overdeck's own Herdr modules, so an answer holds for them and not only
 * for Herdr: `ensureHerdr` starts the server, as `pan up` and the dashboard do.
 * A question whose first way fails tries the fallback of the plan, if it has one;
 * the probe exits 1 when that fails too. docs/WINDOWS.md records the answers.
 *
 * It also runs on Linux and macOS, to work on the probe itself: there it uses a
 * throwaway home and never touches the user's Herdr sessions.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

// The process that starts the server. The probe kills it, as a dashboard can be killed.
if (process.argv[2] === '--start-server') {
  const { ensureHerdr } = await import('../../src/lib/herdr-setup/ensure.ts');
  const { CI, ...env } = process.env; // `ensureHerdr` does nothing in CI.
  const { config, server, skipped } = await ensureHerdr({ mode: 'up', deps: { env } });
  console.log(JSON.stringify({ config, server, skipped }));
  await new Promise(() => { setInterval(() => {}, 60_000); });
}

// Question 10: a host process as the ACP host is one, with a child as its coding agent is one.
if (process.argv[2] === '--host') {
  const { listenOnHostSocket } = await import('../../src/lib/runtimes/host-transport.ts');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)']);
  const server = createServer((_request, response) => response.end(JSON.stringify({ pid: process.pid, child: child.pid })));
  await listenOnHostSocket(server, process.argv[3]);
  await new Promise(() => {});
}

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
process.env.OVERDECK_HOME = join(work, 'overdeck');
process.env.PATH = `${dirname(herdr)}${delimiter}${process.env.PATH}`;

const { Effect } = await import('effect');
const { HerdrApiClient } = await import('../../src/lib/terminal-backends/herdr-api.ts');
const { findHerdrAgent, HerdrBackend, probeHerdrAgentLiveness, readHerdrPaneText } = await import('../../src/lib/terminal-backends/herdr.ts');
const { paneProcessLiveness } = await import('../../src/lib/terminal-backends/herdr-pane-process.ts');
const { openAgentTab } = await import('../../src/lib/terminal-backends/herdr-agent-tab.ts');
const { readPaneShellPid } = await import('../../src/lib/terminal-backends/herdr-pane-shell.ts');
const { controlTerminal, observeTerminal, sizeHerdrTerminal } = await import('../../src/lib/terminal-backends/herdr-stream.ts');
const { herdrEndpoint, herdrSessionName, herdrSocketPath } = await import('../../src/lib/terminal-backends/select.ts');
const { connectHerdrSocket, probeHerdrServer } = await import('../../src/lib/herdr-setup/server-probe.ts');
const { hostEndpoint } = await import('../../src/lib/runtimes/host-transport.ts');
const { generateLauncherScript } = await import('../../src/lib/launcher-generator.ts');
const { harnessPathExport } = await import('../../src/lib/harness-binary.ts');
const { ARG_REWRITING_VARIABLE, findGitBash } = await import('../../src/lib/windows/git-bash.ts');
const { pasteAndSubmitHerdrPane } = await import('../../src/lib/terminal-backends/herdr-submit.ts');

const session = herdrSessionName();
const socket = herdrSocketPath();
const userConfig = join(dirname(dirname(dirname(socket))), 'config.toml');
const serverLog = join(process.env.OVERDECK_HOME, 'logs', `herdr-${session}.log`);
const standInLog = join(out, 'stand-in.log');
writeFileSync(standInLog, '');
const api = new HerdrApiClient();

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
/** Ask one question: `yes`, or `no`; without a fallback that works, `no` fails the probe. */
async function ask(number, question, first, fallback) {
  const answer = { number, question, answer: 'yes', detail: '', ok: true };
  try {
    answer.detail = await first();
  } catch (error) {
    Object.assign(answer, { answer: 'no', detail: text(error), ok: fallback !== undefined });
    if (fallback) try {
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

/** Run `ensureHerdr` in a process of its own; answers with its report and that process. */
async function startServer() {
  const child = spawn(process.execPath, ['--import', 'tsx', import.meta.filename, '--start-server'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  const line = await until('the report of ensureHerdr', 60_000, () => /^\{.*\}$/m.exec(printed)?.[0]);
  const report = JSON.parse(line);
  if (!report.server?.running) throw new Error(`ensureHerdr started no server: ${line}`);
  return { child, report };
}
const ping = () => api.call('ping', {}, { timeoutMs: 2_000 });
const pingWithin = (ms) => until('an answer to ping', ms, ping);
async function stopServer() {
  await api.call('server.stop', {}).catch(() => {});
  await until('the end of the server', 15_000, async () => (await connectHerdrSocket(socket)) !== 'accepts');
}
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

const contextFile = join(work, 'context of the probe.md');
writeFileSync(contextFile, 'The context of the probe.\n');
let launched = 0;
/** Start the stand-in with the launcher that `spawnConversationSession` writes for a conversation without a model. */
async function startStandIn(resume, id, prompt = '') {
  launched += 1;
  const name = `od-probe-${launched}`;
  const launcher = join(work, `launcher ${launched}.sh`);
  writeFileSync(launcher, generateLauncherScript({
    role: 'work', spawnMode: 'conversation', workingDir: work, setTerminalEnv: true, unsetProviderEnv: true,
    managedStateKey: name, ghShim: { id: name, denyGrantLabels: false }, gitGuardMode: 'default', overdeckEnv: { agentId: name },
    extraEnvExports: [harnessPathExport(claude), `export OVERDECK_CONVERSATION=${JSON.stringify(name)}`],
    trapHup: true, baseCommand: 'claude --dangerously-skip-permissions', appendSystemPromptFiles: [contextFile],
    ...(resume ? { resumeSessionId: id } : { sessionId: id }), extraArgs: `--effort "high" ${prompt}`.trim(),
    keepAlive: false, execConversationHarness: true,
  }));
  const before = starts().length;
  const ref = await run(new HerdrBackend(api, { detectTimeoutMs: 30_000, sizeTerminal }).startAgent(await workspace(), {
    name, cwd: work, argv: ['bash', launcher], env: { STAND_IN_LOG: standInLog },
    detection: 'required', tokens: { role: 'conversation', harness: 'claude-code' },
  }));
  const { pid, args } = await until('the start of the stand-in', 15_000, () => starts()[before]);
  return { paneId: ref.paneId, pid, args };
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

const readUserConfig = () => (existsSync(userConfig) ? readFileSync(userConfig, 'utf8') : null);
if (windows && readUserConfig() === null) {
  mkdirSync(dirname(userConfig), { recursive: true });
  writeFileSync(userConfig, '# the own file of the user\n');
}
const userConfigBefore = readUserConfig();
let starter = null;
let shell = null;
let agent = null;
try {
  await ask(1, 'Node connects to the pipe and gets an answer to ping', async () => {
    starter = await startServer();
    const { version, protocol } = await pingWithin(5_000);
    return `${herdrEndpoint(socket)}, Herdr ${version}, protocol ${protocol}, started ${starter.report.server.managedBy}`;
  });

  await ask(5, 'The server lives on after the process that started it is killed', async () => {
    starter.child.kill('SIGKILL');
    await sleep(3_000);
    await pingWithin(5_000);
    return 'started detached, without a console window';
  });

  await ask(2, 'default_shell from the file in HERDR_CONFIG_PATH starts Git Bash', async () => {
    const answer = await askShell();
    shell = answer.pane;
    if (!windows) return answer.detail;
    if (readUserConfig() !== userConfigBefore) throw new Error(`${userConfig} was changed`);
    return `${answer.detail}, from ${starter.report.config.path}; the own file of the user is unchanged`;
  });

  await ask(3, "Herdr detects the stand-in as claude behind Overdeck's launcher", async () => {
    agent = await startStandIn(false, id);
    return `started as claude ${agent.args.join(' ')}`;
  });

  await ask(4, 'pane.read returns the ❯ of the stand-in', async () => {
    await until('❯', 10_000, async () => (await screen(agent.paneId)).includes('❯'));
    return 'as it is';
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
    const second = await startStandIn(true, id);
    await sendMessage(second.paneId, 'second message');
    if (!transcript().startsWith(before)) throw new Error('the transcript was not continued');
    await closePane(second.paneId);
    return version;
  });

  await ask(7, 'Closing the pane ends the stand-in', async () => {
    const shellPid = await readPaneShellPid(agent.paneId, api);
    agent.shellPid = shellPid;
    if (!alive(agent.pid)) throw new Error('the stand-in ended before its pane was closed');
    await closePane(agent.paneId);
    await until(`the end of process ${agent.pid}`, 10_000, () => !alive(agent.pid));
    return `process ${agent.pid} below shell ${shellPid}`;
  }, async () => {
    agent = await startStandIn(true, id);
    const shellPid = await readPaneShellPid(agent.paneId, api);
    spawnSync('taskkill', ['/T', '/F', '/PID', String(shellPid)]);
    await until(`the end of process ${agent.pid}`, 10_000, () => !alive(agent.pid));
    return 'taskkill /T /F on the shell of the pane';
  });

  let settings = null;
  await ask(8, 'The argument /review reaches the agent unchanged, and every path of the launch is a Windows path', async () => {
    const { paneId, args } = await startStandIn(false, randomUUID(), "'/review'");
    await closePane(paneId);
    if (args.at(-1) !== '/review') throw new Error(`the last argument is ${args.at(-1)}`);
    const rewritten = args.filter((arg) => /^\/[a-z]\//.test(arg));
    if (windows && rewritten.length > 0) throw new Error(`not a Windows path: ${rewritten.join(', ')}`);
    const at = args.indexOf('--settings');
    settings = at < 0 ? {} : JSON.parse(args[at + 1]);
    return `claude ${args.join(' ')}`;
  });

  await ask(9, 'With the settings of the launch, a Git Bash below the agent rewrites /review; with * it does not', async () => {
    if (!windows) return 'only Git Bash rewrites arguments';
    if (settings?.env?.[ARG_REWRITING_VARIABLE] !== '') throw new Error(`the launch passes the settings ${JSON.stringify(settings)}`);
    const bash = await findGitBash();
    const seen = (value) => spawnSync(bash, ['-c', 'node -p "process.argv[1]" /review'], {
      encoding: 'utf8', env: { ...process.env, [ARG_REWRITING_VARIABLE]: value },
    }).stdout.trim();
    const [on, off] = [seen(settings.env[ARG_REWRITING_VARIABLE]), seen('*')];
    if (!/^[A-Z]:[\\/].*review$/i.test(on) || off !== '/review') throw new Error(`empty gives ${on}, * gives ${off}`);
    return `empty gives ${on}, * gives ${off}`;
  });

  // Every harness behind a host is launched like this: Herdr detects nothing, and Overdeck reaches it at its socket.
  let host = null;
  const startHost = async () => {
    launched += 1;
    const name = `od-probe-${launched}`;
    const launcher = join(work, `launcher ${launched}.sh`);
    const hostSocket = join(work, `${name}.sock`);
    const command = [process.execPath, '--import', import.meta.resolve('tsx'), import.meta.filename, '--host', hostSocket];
    writeFileSync(launcher, `#!/bin/bash\n${command.map((word) => `'${word}'`).join(' ')}\n`);
    const { paneId } = await run(new HerdrBackend(api, { sizeTerminal }).startAgent(await workspace(), {
      name, cwd: work, argv: ['bash', launcher], env: {}, detection: 'not-required', tokens: { role: 'conversation', harness: 'antigravity' },
    }));
    await until('the marker file of the host', 30_000, () => existsSync(hostSocket));
    const answer = await new Promise((done, fail) => {
      const client = request({ socketPath: hostEndpoint(hostSocket), path: '/', method: 'POST', timeout: 5_000 }, async (response) => {
        done(JSON.parse((await response.toArray()).join('')));
      });
      client.on('timeout', () => client.destroy(new Error('the host did not answer within 5 s')));
      client.on('error', fail).end();
    });
    return { name, paneId, address: hostEndpoint(hostSocket), ...answer };
  };
  const hostEnded = () => until(`the end of the host ${host.pid} and its child ${host.child}`, 10_000, () => !alive(host.pid) && !alive(host.child));
  /** Herdr itself names only the shell here on Windows; Overdeck must still find the host, and miss it once it ended. */
  const startCountedHost = async () => {
    const ended = await startHost();
    if (!await findHerdrAgent(ended.name, api)) throw new Error('Overdeck does not find the running host');
    process.kill(ended.pid, 'SIGKILL');
    await until('Overdeck to miss the host that ended', 10_000, async () => !await findHerdrAgent(ended.name, api));
    const after = await probeHerdrAgentLiveness(ended.name, api);
    if (after.kind !== (windows ? 'absent' : 'exited')) throw new Error(`the liveness of an ended host is ${after.kind}`);
    if (alive(ended.child)) process.kill(ended.child);
    const running = await startHost();
    const found = await probeHerdrAgentLiveness(running.name, api);
    if (found.kind !== 'alive') throw new Error(`the liveness of a running host is ${found.kind}`);
    return running;
  };
  await ask(10, 'A Node host that Herdr does not detect counts as running until it ends, answers over the pipe, and ends with its child when the pane closes', async () => {
    host = await startCountedHost();
    if (!alive(host.pid) || !alive(host.child)) throw new Error('the host or its child ended before the pane was closed');
    await closePane(host.paneId);
    await hostEnded();
    return `${host.address} answered; host ${host.pid} and child ${host.child} ended`;
  }, async () => {
    host = await startCountedHost();
    spawnSync('taskkill', ['/T', '/F', '/PID', String(await readPaneShellPid(host.paneId, api))]);
    await hostEnded();
    return 'taskkill /T /F on the shell of the pane';
  });

  note(`terminal sizes: ${sizes.join(', ')}`);
  await ask('restart', 'After a crash the marker file stays, and Overdeck starts a new server all the same', async () => {
    await stopServer();
    writeFileSync(socket, 'left behind');
    const probe = await probeHerdrServer({ session, socket });
    if (probe.state !== 'dead') throw new Error(`the probe answers ${probe.state}: ${probe.detail}`);
    starter = await startServer();
    await pingWithin(5_000);
    return probe.detail;
  });
} finally {
  starter?.child.kill('SIGKILL');
  await stopServer().catch((error) => console.log(`could not stop the probe's server: ${text(error)}`));
}

if (existsSync(serverLog)) copyFileSync(serverLog, join(out, 'herdr-server.log'));
answers.sort((a, b) => (Number(a.number) || 11) - (Number(b.number) || 11));
const table = ['| | Question | Answer | Detail |', '| --- | --- | --- | --- |',
  ...answers.map((row) => `| ${row.number} | ${row.question} | ${row.answer}${row.ok ? '' : ' (failed)'} | ${row.detail.replaceAll('|', '/')} |`),
  '', ...notes.map((line) => `- ${line}`), ''].join('\n');
writeFileSync(join(out, 'answers.md'), table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
const failed = answers.filter((row) => !row.ok);
if (failed.length > 0) {
  if (existsSync(serverLog)) console.log(`--- Herdr server log\n${readFileSync(serverLog, 'utf8').slice(-8_000)}`);
  console.log(`FAILED: ${failed.map((row) => row.number).join(', ')}`);
}
process.exit(failed.length > 0 ? 1 : 0);
