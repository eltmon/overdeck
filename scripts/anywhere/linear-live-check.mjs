#!/usr/bin/env node
// linear-live-check.mjs — local checks for the Linear agent live check (PAN-6150 WI-2).
//
// Commands (each line of output is "ok   <step>" or "FAILED <step>: <detail>"; exit 0 on success,
// 1 on failure):
//   health [--connect <url>] [--webhook-secret-file <path>]
//       Checks the deployed connect Worker: /healthz reports linear true, /i/linear/install answers
//       400 (not 503), a bad webhook signature and a stale signed webhook answer 401. Sends four
//       requests (three without a secret) and retries none.
//   timeline <sessionId> --key-file <path>
//       Prints a session's activity ids, types and timestamps, and the first activity's delay.
//   probe <identifier> --key-file <path>
//       Runs the IC-1 (issue delegate) and IC-2 (repository suggestions) queries once each.
//   scan <file-or-dir>...
//       Fails when a file holds a token, a secret or a webhook-body field. Prints line numbers only.
//
// Secrets come only from files (the key file is a test-workspace personal API key), never from
// arguments or the environment. Pure logic lives in linear-live-check-lib.mjs.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { checkHealth, probeQueries, scanText, sessionTimeline } from './linear-live-check-lib.mjs';

const [command, ...rest] = process.argv.slice(2);
let failed = false;
const ok = (step) => console.log(`ok   ${step}`);
const fail = (step, detail) => {
  failed = true;
  console.log(`FAILED ${step}: ${detail}`);
};

function option(name) {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
}

async function secretFile(step, name) {
  const path = option(name);
  let value = '';
  if (path === undefined) {
    fail(step, `${name} is required`);
    return undefined;
  }
  try {
    value = (await readFile(path, 'utf8')).trim();
  } catch {
    fail(step, `cannot read ${name}`);
    return undefined;
  }
  if (value === '') {
    fail(step, `${name} is empty`);
    return undefined;
  }
  return value;
}

async function filesUnder(path) {
  if (!(await stat(path)).isDirectory()) return [path];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => filesUnder(join(path, e.name))));
  return nested.flat();
}

if (command === 'health') {
  const connect = option('--connect') ?? 'https://connect.overdeck.ai';
  const webhookSecret = option('--webhook-secret-file') === undefined ? undefined : await secretFile('health', '--webhook-secret-file');
  if (!failed) {
    const result = await checkHealth({ connect, fetch, now: Date.now, webhookSecret });
    for (const s of result.steps) {
      if (s.ok) ok(s.name);
      else fail(s.name, s.detail);
    }
  }
} else if (command === 'timeline' && rest[0] !== undefined && !rest[0].startsWith('--')) {
  const apiKey = await secretFile('timeline', '--key-file');
  if (apiKey !== undefined) {
    try {
      const t = await sessionTimeline({ sessionId: rest[0], apiKey, fetch });
      ok(`session ${t.sessionId} createdAt ${t.createdAt}`);
      for (const a of t.activities) ok(`activity ${a.id} ${a.type} ${a.createdAt}`);
      if (t.firstActivityMs === null) fail('first-activity', 'no activities');
      else ok(`first-activity-ms ${t.firstActivityMs}`);
    } catch (error) {
      fail('timeline', error instanceof Error ? error.message : 'failed');
    }
  }
} else if (command === 'probe' && rest[0] !== undefined && !rest[0].startsWith('--')) {
  const apiKey = await secretFile('probe', '--key-file');
  if (apiKey !== undefined) {
    try {
      const { ic1, ic2 } = await probeQueries({ apiKey, fetch, identifier: rest[0] });
      if (ic1.ok) ok(`ic1-issue-delegate delegateNull ${ic1.delegateNull}`);
      else fail('ic1-issue-delegate', ic1.errors.join('; ') || 'no issue');
      if (ic2.ok) ok(`ic2-repository-suggestions suggestions ${ic2.suggestions}`);
      else fail('ic2-repository-suggestions', ic2.errors.join('; ') || 'malformed answer');
    } catch {
      fail('probe', 'Linear could not be reached');
    }
  }
} else if (command === 'scan' && rest.length > 0) {
  for (const target of rest) {
    let files;
    try {
      files = await filesUnder(target);
    } catch {
      fail('scan', `cannot read ${target}`);
      continue;
    }
    for (const file of files) {
      const findings = scanText(await readFile(file, 'utf8'));
      for (const f of findings) fail('scan', `${file}:${f.line} ${f.pattern.trim()}`);
      if (findings.length === 0) ok(`scan ${file}`);
    }
  }
} else {
  fail('usage', 'health [--connect <url>] [--webhook-secret-file <path>] | timeline <sessionId> --key-file <path> | probe <identifier> --key-file <path> | scan <file-or-dir>...');
}

process.exit(failed ? 1 : 0);
