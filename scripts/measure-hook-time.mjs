#!/usr/bin/env node
//
// measure-hook-time.mjs — how long Overdeck's hooks take for one Bash call (PAN-8130, under 50 ms on Linux).
//
// Usage: npm run build:scripts && node scripts/measure-hook-time.mjs [--old <folder of bash hooks>] [--rounds 50]
//
// One round starts each program that a Bash call runs, one after the other through `sh -c`, and
// adds the times. A second process stands for the dashboard and answers {}. With --old, the bash
// hooks before PAN-8130 are measured too; old and new alternate, so both see the same load:
// `git archive <commit> sync-sources/hooks | tar -x -C <folder>` gives such a folder.
// Believe the numbers only at a load under a quarter of the CPU count; the script prints both.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'overdeck-hook.cjs');
/** The programs that the settings registered for a Bash call before PAN-8130. */
const OLD_HOOKS = [
  ['PreToolUse', ['pre-tool-hook', 'auto-approve-hook', 'gh-issue-trailer-hook', 'tmux-send-keys-guard']],
  ['PostToolUse', ['heartbeat-hook', 'permission-event-hook']],
];
const SERVER = `
  const server = require('node:http').createServer((req, res) => {
    req.resume().on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
  });
  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;

const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

const { values } = parseArgs({ options: { old: { type: 'string' }, rounds: { type: 'string', default: '50' } } });
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds must be a whole number above 0');
if (!existsSync(PROGRAM)) throw new Error(`${PROGRAM} is missing — run npm run build:scripts first`);

/** The entry that Linux and macOS settings hold: the registered Node, else the one on PATH. */
const entry = (event) => `N=${quote(process.execPath)}; [ -x "$N" ] || N=node; exec "$N" ${quote(PROGRAM)} ${event}`;
const variants = { new: [['PreToolUse', [entry('PreToolUse')]], ['PostToolUse', [entry('PostToolUse')]]] };
if (values.old) {
  const folder = resolve(values.old);
  variants.old = OLD_HOOKS.map(([event, names]) => [event, names.map((name) => {
    if (!existsSync(join(folder, name))) throw new Error(`${join(folder, name)} is missing`);
    return quote(join(folder, name));
  })]);
}

const root = mkdtempSync(join(tmpdir(), 'hook-time-'));
const server = spawn(process.execPath, ['-e', SERVER], { stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const port = await new Promise((done) => server.stdout.once('data', (data) => done(String(data).trim())));
  const overdeckHome = join(root, '.overdeck');
  mkdirSync(overdeckHome);
  writeFileSync(join(overdeckHome, 'internal-token'), 'token\n');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OVERDECK_HOME: overdeckHome,
    OVERDECK_DASHBOARD_URL: `http://127.0.0.1:${port}`,
    OVERDECK_AGENT_ID: 'agent-pan-1',
    OVERDECK_LAUNCH_ID: 'launch-1',
    CLAUDE_PID: String(process.pid),
  };

  /** Milliseconds of one round for each event. */
  const measure = (variant) => Object.fromEntries(variants[variant].map(([event, commands]) => {
    const input = JSON.stringify({
      session_id: `session-${variant}`,
      transcript_path: join(root, 'session.jsonl'),
      cwd: root,
      hook_event_name: event,
      tool_name: 'Bash',
      tool_input: { command: 'ls -la', description: 'List files' },
      ...(event === 'PostToolUse' ? { tool_response: { stdout: 'a file\n'.repeat(200), stderr: '' } } : {}),
    });
    const began = performance.now();
    for (const command of commands) {
      const { status, stderr } = spawnSync('sh', ['-c', command], { input, env, cwd: root, encoding: 'utf8' });
      if (status !== 0) throw new Error(`${command} ended with ${status}: ${stderr}`);
    }
    return [event, performance.now() - began];
  }));

  const samples = Object.fromEntries(Object.keys(variants).map((variant) => [variant, []]));
  // The first starts read the files from the disk.
  for (const variant of Object.keys(variants)) measure(variant);
  for (let round = 0; round < rounds; round += 1) for (const variant of Object.keys(variants)) samples[variant].push(measure(variant));

  const median = (numbers) => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)].toFixed(1);
  console.log(`load ${loadavg()[0].toFixed(1)} on ${cpus().length} CPUs, Node ${process.version}, median of ${rounds} rounds`);
  for (const [variant, all] of Object.entries(samples)) {
    const sum = median(all.map((sample) => sample.PreToolUse + sample.PostToolUse));
    console.log(`${variant}: ${sum} ms for one Bash call (PreToolUse ${median(all.map((s) => s.PreToolUse))}, PostToolUse ${median(all.map((s) => s.PostToolUse))})`);
  }
} finally {
  server.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
