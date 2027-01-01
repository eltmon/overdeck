/**
 * What do the sign-ins of Claude Code, Codex and Antigravity print and ask, and how do they end? (PAN-8317)
 *
 *   node scripts/sign-in-probe/probe.mjs [claude=<path>] [codex=<path>] [agy=<path>] [out=<file>]
 *
 * Runs each real program in a terminal, once for each case, and prints one block for each. A program
 * without a path comes from PATH. docs/SIGN-IN-PROGRAMS.md records the answers.
 *
 * No account is used and no sign-in is finished. Every run gets a new, empty home and only the variables of
 * `KEPT`, because a real `login` replaces the sign-in of every agent on this computer. On macOS and Windows
 * the programs use the keychain and the credential manager, which a new home does not move, so there the
 * probe runs in CI only. A program that opens the browser reaches a stand-in, which notes the address.
 *
 * Claude Code and agy also get a made-up code for the page (PAN-8447), typed as Overdeck types it.
 *
 * Codex uses port 1455 for every sign-in: the probe ends a `codex login` that waits on this computer.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const windows = process.platform === 'win32';
/** How long the first case of a program looks for a question; the others go on soon after the address. */
const WAIT_MS = 10_000;
const SETTLE_MS = 2_000;
const END_MS = 8_000;
/** The provider has to refuse a code first. */
const CODE_END_MS = 20_000;

/** The sign-in of each program, and its sign-in on a computer without a screen. */
export const PROGRAMS = {
  claude: { screen: ['auth', 'login', '--claudeai'], noScreen: ['auth', 'login', '--claudeai'] },
  codex: { screen: ['login'], noScreen: ['login', '--device-auth'] },
  agy: { screen: ['login'], noScreen: ['login', '--no-browser'] },
};

/** Codes that no provider gave: a whole one, which is wrong, and one without the part after its `#`. */
export const MADE_UP = { wrong: 'probeMadeUpCode4417#probeMadeUpState20', cut: 'probeMadeUpCode4417' };

const KEPT = new Set([
  'PATH', 'LANG', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMW6432', 'PROGRAMDATA', 'COMMONPROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
]);

/** The variables of one run: nothing in them leads to the home, a key or the keyring of the user. */
export function probeEnv(home, { screen, browser, env = process.env } = {}) {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => KEPT.has(name.toUpperCase())));
  const path = Object.keys(kept).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  return {
    ...kept,
    [path]: `${join(home, 'bin')}${delimiter}${kept[path] ?? ''}`,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TMPDIR: join(home, 'tmp'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    TERM: 'xterm-256color',
    // A display that no computer has, and the stand-in: the page must never open at the user's own screen.
    ...(screen ? { DISPLAY: ':8317' } : {}),
    ...(screen && !windows ? { BROWSER: join(home, 'bin', 'xdg-open') } : {}),
    ...(browser ? { BROWSER: browser } : {}),
  };
}

/** The terminal of Windows sends a jump to a place where the program sent a new line or spaces. */
const unfoldJumps = (text) => text
  .replace(/\x1b\[(?:\d+(?:;\d+)?)?H/g, '\n')
  .replace(/\x1b\[(\d*)C/g, (_, count) => ' '.repeat(Number(count || 1)));

/** The text without its colors, the query of an address, a one-time code, the made-up code and the home. */
export function cutSecrets(text, home) {
  return unfoldJumps(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[()][A-Z0-9]|[=>78])/g, '')
    .replace(/\b(https?:\/\/[^\s?#]+)[?#]\S+/g, '$1?…')
    .replace(/(?<![A-Za-z0-9])[A-Z0-9]{4}-[A-Z0-9]{4,6}(?![A-Z0-9])/g, '*****')
    .replace(/probeMadeUpCode\d+(?:#probeMadeUpState\d+)?/g, '<code>')
    .replaceAll(home, '<home>')
    .split(/\r?\n/)
    .map((line) => line.slice(line.lastIndexOf('\r') + 1).trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(ms, read) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value || Date.now() > deadline) return value;
    await sleep(100);
  }
}

/** Every process as `{ pid, parent, name }`. */
function processes() {
  const text = windows
    ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }'], { encoding: 'utf8' })
    : execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], { encoding: 'utf8' })
      // A zombie has ended; only its parent did not ask yet.
      .replace(/^\s*\d+\s+\d+\s+Z.*$/gm, '').replace(/^(\s*\d+\s+\d+)\s+\S+/gm, '$1');
  return text.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), name: match[3] }] : [];
  });
}

function treeOf(pid) {
  const all = processes();
  const tree = all.filter((entry) => entry.pid === pid);
  for (const entry of tree) tree.push(...all.filter((child) => child.parent === entry.pid && child.pid !== pid));
  return tree;
}

const alive = (tree) => {
  const now = new Map(processes().map((entry) => [entry.pid, entry.name]));
  return tree.filter((entry) => now.get(entry.pid) === entry.name);
};

function endLeftovers(tree) {
  for (const { pid } of alive(tree)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It ended by itself.
    }
  }
}

/** A new home with a stand-in for the browser. Windows has none: there a program reaches the real one. */
function newHome() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'sign-in-')));
  for (const folder of ['bin', 'tmp', join('AppData', 'Roaming'), join('AppData', 'Local')]) mkdirSync(join(home, folder), { recursive: true });
  for (const name of windows ? [] : ['xdg-open', 'open']) {
    writeFileSync(join(home, 'bin', name), `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$last" >> '${join(home, 'opened')}'\n`);
    chmodSync(join(home, 'bin', name), 0o755);
  }
  return home;
}

function removeHome(home) {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    // On the machines of CI, which are thrown away, a browser may still hold a file of it.
    if (!windows) throw error;
  }
}

const openedIn = (home) => (existsSync(join(home, 'opened')) ? readFileSync(join(home, 'opened'), 'utf8').trim().split('\n') : []);

/** Where the page sends the browser at the end, when that is this computer. */
function callbackOf(address) {
  const url = new URL(address);
  const callback = url.searchParams.get('redirect_uri');
  if (!callback || !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(callback)) return null;
  const refused = new URL(callback);
  refused.searchParams.set('error', 'access_denied');
  refused.searchParams.set('state', url.searchParams.get('state') ?? '');
  return refused;
}

const isBrowser = (entry) => /^(msedge|chrome|firefox|iexplore|Safari)(\.exe)?$/i.test(entry.name.split('/').pop());

async function run(spawnPty, file, args, { screen, browser, end, wait, code }) {
  const home = newHome();
  const env = probeEnv(home, { screen, browser });
  const before = new Set(processes().map((entry) => entry.pid));
  const batch = windows && /^\.(cmd|bat)$/i.test(extname(file));
  // So wide that no address is broken into two lines.
  const pty = spawnPty(batch ? 'cmd.exe' : file, batch ? ['/d', '/c', file, ...args] : args, { cols: 3000, rows: 50, cwd: home, env });
  const started = Date.now();
  let text = '';
  let exit = null;
  pty.onData((chunk) => { text += chunk; });
  pty.onExit(({ exitCode, signal }) => { exit = { code: exitCode, signal: signal || null, at: Date.now() }; });
  const result = { asked: Date.now(), note: '' };
  let tree = [];
  let browsers = [];
  try {
    if (!wait) {
      await until(WAIT_MS, () => exit || /https:\/\//.test(text));
      await sleep(SETTLE_MS);
    } else await until(WAIT_MS, () => exit);
    tree = treeOf(pty.pid);
    const shownBy = text.length;
    browsers = processes().filter((entry) => !before.has(entry.pid) && isBrowser(entry));
    result.browser = browsers.length > 0;
    const opened = openedIn(home);
    if (!exit) {
      result.asked = Date.now();
      if (end === 'refused') {
        const printed = unfoldJumps(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').match(/https:\/\/\S+/g) ?? [];
        const callback = [...opened, ...printed].map(callbackOf).find(Boolean);
        if (!callback) result.note = 'no callback to this computer in any address, so nobody could refuse';
        else {
          const answer = await fetch(callback, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch((error) => error);
          result.note = `the callback answered ${answer.status ?? cutSecrets(String(answer.cause ?? answer), home)}`;
        }
      } else if (end === 'code') {
        pty.write(code);
        await sleep(300);
        pty.write('\r');
      } else if (end === 'ctrl-c') pty.write('\x03');
      else if (end === 'closed') pty.destroy ? pty.destroy() : pty.kill();
      await until(end === 'code' ? CODE_END_MS : END_MS, () => (end === 'closed' ? alive(tree).length === 0 : exit));
    }
    const ended = Date.now();
    await sleep(500);
    result.end = exit ? `exit ${exit.code}${exit.signal ? `, signal ${exit.signal}` : ''} after ${((exit.at - result.asked) / 1000).toFixed(1)} s` : `no end within ${((ended - result.asked) / 1000).toFixed(0)} s`;
    if (exit && exit.at < result.asked) result.end = `exit ${exit.code} by itself, ${((exit.at - started) / 1000).toFixed(1)} s after its start`;
    result.left = alive(tree).filter((entry) => !isBrowser(entry)).map((entry) => entry.name.split('/').pop());
    result.waiting = cutSecrets(text.slice(0, shownBy), home);
    result.after = cutSecrets(text.slice(shownBy), home);
    const plain = text.match(/https:\/\/[^\s\x1b]+/g) ?? [];
    result.opened = opened.map((address) => `${cutSecrets(address, home)} (${plain.includes(address) ? 'the printed address' : 'not the printed address'})`);
    return result;
  } finally {
    // A browser that the program started has its profile in the new home and keeps it open.
    endLeftovers(windows ? [...tree, ...browsers] : tree);
    if (!exit) try { pty.kill(); } catch { /* It is gone. */ }
    await sleep(300);
    removeHome(home);
  }
}

function findInPath(name) {
  try {
    return execFileSync(windows ? 'where.exe' : 'which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
  } catch {
    return null;
  }
}

async function main() {
  if (process.platform !== 'linux' && !process.env.CI) {
    throw new Error('On macOS and Windows the probe runs in CI only: a new home does not move the keychain or the credential manager.');
  }
  const given = Object.fromEntries(process.argv.slice(2).map((argument) => argument.split(/=(.*)/s, 2)));
  const { spawn } = await import('@lydell/node-pty');
  const indent = (text) => text.split('\n').map((line) => `    | ${line}`).join('\n');

  async function probe(name) {
    const { screen, noScreen } = PROGRAMS[name];
    const file = given[name] || findInPath(name);
    if (!file) return `\n## ${name}: not installed, nothing proved`;
    const home = newHome();
    let version;
    try {
      version = execFileSync(file, ['--version'], { encoding: 'utf8', env: probeEnv(home), cwd: home, timeout: 60_000, shell: windows && /\.(cmd|bat)$/i.test(file) }).trim().split('\n')[0];
    } catch (error) {
      version = `unknown version (${error.code ?? error.status})`;
    }
    removeHome(home);
    const cases = [
      ['a screen, then Ctrl+C', screen, { screen: true, end: 'ctrl-c', wait: true }],
      ['a screen, then refused in the browser', screen, { screen: true, end: 'refused' }],
      ['a screen, then its terminal is closed', screen, { screen: true, end: 'closed' }],
      ['no screen, then Ctrl+C', noScreen, { screen: false, end: 'ctrl-c', wait: true }],
    ];
    // Codex gives a code and wants none.
    const codeCases = name === 'codex' ? [] : [
      ['no screen, then a wrong code', noScreen, { screen: false, end: 'code', code: MADE_UP.wrong }],
      ['no screen, then a code without its # part', noScreen, { screen: false, end: 'code', code: MADE_UP.cut }],
      // As on a server with a screen that the person does not sit at. agy has `--no-browser` for it.
      ...(name === 'claude' ? [['a screen and BROWSER=true, then Ctrl+C', noScreen, { screen: true, browser: 'true', end: 'ctrl-c', wait: true }]] : []),
    ];
    async function answer([title, args, options]) {
      const lines = [];
      const say = (line) => { lines.push(line); };
      say(`\n### ${name} ${args.join(' ')}: ${title}`);
      try {
        const result = await run(spawn, file, args, options);
        say(`  printed${options.wait ? ` in ${WAIT_MS / 1000} s` : ''}:\n${indent(result.waiting)}`);
        say(`  opened: ${result.opened.join(', ') || (result.browser ? 'a browser started' : 'nothing seen')}`);
        if (result.note) say(`  ${result.note}`);
        say(`  end: ${result.end}; left running: ${result.left.join(', ') || 'nothing'}`);
        if (result.after) say(`  printed after that:\n${indent(result.after)}`);
      } catch (error) {
        say(`  the probe failed: ${error instanceof Error ? error.message : error}`);
      }
      return lines.join('\n');
    }
    const inTurn = async (some) => {
      const answers = [];
      for (const one of some) answers.push(await answer(one));
      return answers;
    };
    // The cases with a code need no port and no browser, so they run beside the others, but not on Windows (see below).
    const answers = windows ? await inTurn([...cases, ...codeCases]) : (await Promise.all([cases, codeCases].map(inTurn))).flat();
    return [`\n## ${name} ${version}`, ...answers].join('\n');
  }

  const report = [`# ${process.platform} ${process.arch}, ${new Date().toISOString().slice(0, 10)}`];
  const names = Object.keys(PROGRAMS);
  // The programs share nothing, so they run side by side. On Windows a real browser starts, and only one
  // program at a time shows whose it was.
  if (windows) for (const name of names) report.push(await probe(name));
  else report.push(...await Promise.all(names.map(probe)));
  console.log(report.join('\n'));
  if (given.out) writeFileSync(given.out, `${report.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
  process.exit(0);
}
