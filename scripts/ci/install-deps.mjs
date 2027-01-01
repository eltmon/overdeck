#!/usr/bin/env node
// PAN-7089: retries a transient registry failure (seen as npm/bun 403s on
// main 2026-12-23, run 51273198445) instead of failing CI on one attempt.
// Classifies by the installer's own output text, not its exit code: bun
// exits 127 for both a 403 and an integrity error alike, because it still
// runs the `prepare` script after a failed download.
//
// PAN-7650: `package <file.tgz>` installs a packed package once into a folder that
// it then removes. What stays is npm's cache, from which a later step of the job
// can install without the network.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALLERS = {
  bun: ['bun', 'install', '--frozen-lockfile'],
  npm: ['npm', 'ci'],
};
/** The one command for the packed package, so that the smoke asks npm's cache for what the download step put there. */
export const npmInstallCommand = (prefix, tarball) => ['npm', 'install', '--prefix', prefix, '--no-audit', '--no-fund', tarball];
const RETRY_WAITS_MS = [10_000, 30_000];
// Matched on the output, never the exit code: bun exits 127 for a 403 and for
// an integrity error alike, because it still runs the `prepare` script.
const NEVER_RETRY = [
  /lockfile is frozen/i,
  /failed to parse lockfile/i,
  /integrity ?check ?failed/i,
  /\bcode (?:EUSAGE|EINTEGRITY)\b/,
];
// bun exits 0 when an optional package's download fails, and leaves it out.
const SKIPPED_DOWNLOAD = /^warn: GET \S+ - [45]\d\d\s*$/m;
// PAN-7556: what a network failure looks like in an installer's output. A 404 is none.
// src/lib/cloister/ci-setup-failure.ts reads the same texts from the job log.
export const NETWORK_ERROR = /(?:- |: |\berror |\bcode E|\bstatus(?: code)? )(?:403|408|429|5\d\d)\b|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)\b|socket hang up/;
const ANSI = /\u001b\[[0-9;]*m/g;

// The global setTimeout, not node:timers/promises: Vitest cannot fake that one.
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function runCommand([command, ...args]) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8');
      child[name].on('data', (text) => {
        output += text;
        process[name].write(text);
      });
    }
    child.on('error', (error) => resolve({ code: 1, output, startError: error.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

function reason(output) {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const line = lines.find((l) => /^(?:npm )?error\b/i.test(l)) ?? lines.find((l) => SKIPPED_DOWNLOAD.test(l));
  return (line ?? 'no error line in the output').replaceAll('%', '%25');
}

/** Tells the job that its setup did not fail at the network, so its step `setup failed: network` is skipped. */
function writeSetupFault() {
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, 'SETUP_FAULT=install\n');
}

export async function installWithRetry(command, { run = runCommand, log = console.log, fault = () => {} } = {}) {
  const label = command.join(' ');
  const attempts = RETRY_WAITS_MS.length + 1;
  for (let attempt = 1; ; attempt += 1) {
    const result = await run(command);
    const output = result.output.replace(ANSI, '');
    if (result.startError) {
      log(`::error title=Install failed::${label} could not start: ${result.startError}`);
      fault();
      return result.code;
    }
    const skipped = result.code === 0 && SKIPPED_DOWNLOAD.test(output);
    if (result.code === 0 && !skipped) return 0;
    const why = reason(output);
    if (!skipped && NEVER_RETRY.some((pattern) => pattern.test(output))) {
      log(`::error title=Install failed::${label} failed (exit ${result.code}) and is not retried: ${why}`);
      fault();
      return result.code;
    }
    if (attempt === attempts) {
      const code = skipped ? 1 : result.code;
      log(`::error title=Install failed::${label} failed on all ${attempts} attempts (exit ${code}): ${why}`);
      if (!NETWORK_ERROR.test(output)) fault();
      return code;
    }
    const waitMs = RETRY_WAITS_MS[attempt - 1];
    log(`::warning title=Install retried::${label} attempt ${attempt} of ${attempts} failed; retrying in ${waitMs / 1000} s: ${why}`);
    await sleep(waitMs);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const [mode, file] = process.argv.slice(2);
  if (mode === 'package' && file) {
    const prefix = mkdtempSync(join(tmpdir(), 'install-package-'));
    process.exitCode = await installWithRetry(npmInstallCommand(prefix, resolve(file)), { fault: writeSetupFault });
    rmSync(prefix, { recursive: true, force: true });
  } else if (INSTALLERS[mode]) {
    process.exitCode = await installWithRetry(INSTALLERS[mode], { fault: writeSetupFault });
  } else {
    console.error('usage: node scripts/ci/install-deps.mjs <bun|npm>\n       node scripts/ci/install-deps.mjs package <file.tgz>');
    process.exitCode = 2;
  }
}
