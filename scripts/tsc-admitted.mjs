#!/usr/bin/env node
/**
 * Run one `tsc` process under machine-wide gate admission (PAN-5248).
 *
 * Usage: node scripts/tsc-admitted.mjs <tsc args…>
 *
 * Every `tsc` lane goes through this wrapper. Run alone, a lane queues for
 * CPU and memory itself; inside `npm run typecheck` or `npm run
 * lint:effect-diagnostics` it finds `OVERDECK_GATE_ADMITTED=1` from
 * `scripts/gate-admitted.mjs` and runs tsc directly (PAN-5617). It runs
 * `node_modules/.bin/tsc` from the current directory with inherited stdio
 * and exits with tsc's exit code.
 * Its own messages go to stderr, prefixed `[gate-admission]`.
 *
 * PAN-6116: a `--noEmit` lane is incremental. The wrapper adds `--incremental`
 * and a `--tsBuildInfoFile` under `.cache/tsc/` in the current directory, one
 * file for each argument list, so a rerun checks only what changed. Delete
 * `.cache/tsc` to start from scratch. A lane checks from scratch, with its
 * arguments unchanged:
 *   - under CI;
 *   - when the caller sets `--incremental`, `--tsBuildInfoFile`, watch or build
 *     mode itself;
 *   - for the Effect diagnostics lanes (`tsconfig.effect-diag.json`): tsc keeps
 *     stored plugin findings when only the plugin's options change;
 *   - when the file cannot be written, because tsc would report `error TS5033`.
 *     The wrapper then prints one `[tsc-cache]` line to stderr.
 *
 * Under CI, OVERDECK_GATE_ADMISSION=0 or OVERDECK_GATE_ADMITTED=1 it runs tsc
 * directly and loads nothing but Node built-ins. Otherwise it loads the
 * admission runner through tsx. A memory timeout exits 75 without running tsc;
 * any other admission failure runs tsc unadmitted.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, mkdirSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const tscBin = join(process.cwd(), 'node_modules', '.bin', 'tsc');

try {
  accessSync(tscBin, fsConstants.X_OK);
} catch {
  process.stderr.write("✖ missing node_modules/.bin/tsc — run 'bun install' first (never falling back to the npm registry).\n");
  process.exit(1);
}

function bypassAdmission(env) {
  return Boolean(env.CI) || env.OVERDECK_GATE_ADMISSION === '0' || env.OVERDECK_GATE_ADMITTED === '1';
}

const OWN_MODE_FLAGS = ['--incremental', '--tsBuildInfoFile', '--watch', '-w', '--build', '-b'];

/** PAN-6116: the flags that make this lane reuse the results of its last run, or none. */
function incrementalArgs(args, env) {
  if (env.CI || !args.includes('--noEmit')) return [];
  if (OWN_MODE_FLAGS.some((flag) => args.includes(flag))) return [];
  if (args.some((arg) => arg.endsWith('tsconfig.effect-diag.json'))) return [];
  const dir = join(process.cwd(), '.cache', 'tsc');
  const file = join(dir, `${createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16)}.tsbuildinfo`);
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, fsConstants.W_OK);
    if (existsSync(file)) accessSync(file, fsConstants.W_OK);
  } catch (error) {
    process.stderr.write(`[tsc-cache] checking from scratch: ${error.message}\n`);
    return [];
  }
  return ['--incremental', '--tsBuildInfoFile', file];
}

const tscArgs = [...args, ...incrementalArgs(args, process.env)];

/** Run tsc unadmitted and exit with its code (or 128 + signal number). */
function runDirect() {
  const child = spawn(tscBin, tscArgs, { stdio: 'inherit' });
  const forward = (signal) => () => { child.kill(signal); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, forward(signal));
  child.once('error', (error) => {
    process.stderr.write(`[gate-admission] could not start ${tscBin}: ${error.message}\n`);
    process.exit(1);
  });
  child.once('exit', (code, signal) => {
    const signalNumber = signal ? osConstants.signals[signal] : undefined;
    process.exit(code ?? (signalNumber === undefined ? 1 : 128 + signalNumber));
  });
}

if (bypassAdmission(process.env)) {
  runDirect();
} else {
  let run;
  try {
    const { register } = await import('tsx/esm/api');
    register();
    run = await import(new URL('../src/lib/cloister/gate-admission-run.ts', import.meta.url).href);
  } catch (error) {
    process.stderr.write(`[gate-admission] proceeding without admission: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  if (run) {
    process.exitCode = await run.runAdmittedCommand({
      footprintKey: run.tscFootprintKey(args),
      command: tscBin,
      args: tscArgs,
      cwd: process.cwd(),
    });
  } else {
    runDirect();
  }
}
